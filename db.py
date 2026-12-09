"""
共享数据库模块 - OceanBase (MySQL 兼容协议) 持久化存储
替代原有的 SQLite / JSON 存储，提供用户、客户画像、对话记录、投研报告的持久化。

数据库表：
- users: 用户（JWT 认证）
- customer_profiles: 客户画像
- conversations: 对话记录
- research_reports: 投研报告

连接配置（来自 settings.py / .env，环境变量 OB_HOST / OB_PORT / OB_USER / OB_PASSWORD / OB_DATABASE）：
  OB_HOST       OceanBase OBProxy 地址
  OB_PORT       OceanBase OBProxy 端口（默认 2883）
  OB_USER       形如 ria@cf_ria#obtest（用户名@租户名#集群名）
  OB_PASSWORD   数据库密码
  OB_DATABASE   目标库名（不存在时首次连接自动创建，默认 wealth_advisor）
"""
import json
import logging
import queue
import threading
from datetime import datetime, date, time as dtime
from decimal import Decimal
from typing import Any, Dict, List, Optional, Tuple

from lumina_access import CHAT_TABS, MANAGED_PREFIX, can_access_conversation, current_identity, scoped_customer_id

import pymysql
import pymysql.cursors

from settings import settings

logger = logging.getLogger(__name__)

# ========== 连接池配置 ==========
# OceanBase OBProxy 最大连接数通常较充足，这里限制本地连接池上限
POOL_SIZE = max(2, getattr(settings, "db_pool_size", 8))
POOL_WAIT_TIMEOUT = 30  # 秒，池满时等待归还连接的超时时间

_pool_queue: "queue.Queue[pymysql.connections.Connection]" = queue.Queue(maxsize=POOL_SIZE)
_pool_lock = threading.RLock()
_pool_total = 0  # 当前已创建（含已借出）的连接总数


def _is_alive(conn: pymysql.connections.Connection) -> bool:
    """检查连接是否仍存活（不自动重连，异常则丢弃该连接）"""
    try:
        conn.ping()
        return True
    except Exception:
        return False


def _close_silently(conn: Optional[pymysql.connections.Connection]):
    try:
        if conn is not None:
            conn.close()
    except Exception:
        pass


def _new_connection() -> pymysql.connections.Connection:
    """创建一条新的 OceanBase 连接（会话时区对齐北京时间，与原 SQLite 本地时间语义一致）"""
    if not settings.ob_user or not settings.ob_password:
        raise RuntimeError(
            "未配置 OceanBase 连接信息，请在 .env 中设置 OB_USER / OB_PASSWORD（OB_HOST / OB_PORT / OB_DATABASE 可选）"
        )
    conn = pymysql.connect(
        host=settings.ob_host,
        port=int(settings.ob_port),
        user=settings.ob_user,
        password=settings.ob_password,
        database=settings.ob_database or None,
        charset="utf8mb4",
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=True,
        connect_timeout=10,
        read_timeout=120,
        write_timeout=120,
    )
    with conn.cursor() as cur:
        cur.execute("SET time_zone = '+08:00'")
    return conn


def get_connection() -> pymysql.connections.Connection:
    """
    从连接池获取一条可用连接（池满则等待）。
    兼容旧接口名；使用完成后必须调用 release_connection(conn) 归还。
    """
    return _acquire()


def _acquire() -> pymysql.connections.Connection:
    """从池中借出连接；若无空闲则创建（未达上限）或阻塞等待"""
    global _pool_total
    while True:
        conn = None
        try:
            conn = _pool_queue.get_nowait()
        except queue.Empty:
            pass

        if conn is not None and _is_alive(conn):
            return conn
        if conn is not None:
            with _pool_lock:
                _pool_total = max(0, _pool_total - 1)
            _close_silently(conn)
            continue

        with _pool_lock:
            if _pool_total < POOL_SIZE:
                _pool_total += 1
                try:
                    return _new_connection()
                except Exception:
                    _pool_total = max(0, _pool_total - 1)
                    raise

        # 池已满且无空闲连接：等待其他调用方归还
        try:
            conn = _pool_queue.get(timeout=POOL_WAIT_TIMEOUT)
        except queue.Empty:
            raise RuntimeError("数据库连接池已满，等待连接超时") from None
        if _is_alive(conn):
            return conn
        with _pool_lock:
            _pool_total = max(0, _pool_total - 1)
        _close_silently(conn)


def release_connection(conn: Optional[pymysql.connections.Connection]):
    """归还连接到池中；若池已满则关闭该连接"""
    if conn is None:
        return
    try:
        conn.rollback()  # 丢弃残留事务，避免污染复用连接
    except Exception:
        pass
    try:
        _pool_queue.put_nowait(conn)
    except queue.Full:
        global _pool_total
        with _pool_lock:
            _pool_total = max(0, _pool_total - 1)
        _close_silently(conn)


def close_all_connections():
    """清空并关闭连接池（用于应用退出时清理）"""
    global _pool_total
    while True:
        try:
            conn = _pool_queue.get_nowait()
        except queue.Empty:
            break
        _close_silently(conn)
    with _pool_lock:
        _pool_total = 0
    logger.info("OceanBase 连接池已关闭")


# ========== 建表 DDL（OceanBase MySQL 兼容语法，幂等） ==========

_SCHEMA_STATEMENTS: List[str] = [
    # 用户表（JWT认证）
    """
    CREATE TABLE IF NOT EXISTS users (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        username VARCHAR(64) NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        display_name VARCHAR(100) NOT NULL DEFAULT '',
        email VARCHAR(150) NOT NULL DEFAULT '',
        role VARCHAR(20) NOT NULL DEFAULT 'user',
        is_active TINYINT NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_users_username (username),
        CONSTRAINT chk_users_role CHECK (role IN ('user', 'admin'))
    ) DEFAULT CHARSET=utf8mb4
    """,
    # 客户画像表
    """
    CREATE TABLE IF NOT EXISTS customer_profiles (
        customer_id VARCHAR(64) NOT NULL,
        name VARCHAR(100) NOT NULL,
        risk_tolerance VARCHAR(32) NOT NULL DEFAULT '平衡型',
        investment_experience VARCHAR(32) NOT NULL DEFAULT '一般',
        investment_horizon VARCHAR(32) NOT NULL DEFAULT '中期',
        investment_amount VARCHAR(32) NOT NULL DEFAULT '50-100万',
        focus_sectors VARCHAR(255) NOT NULL DEFAULT '科技,消费',
        age INT NOT NULL DEFAULT 35,
        occupation VARCHAR(128) NOT NULL DEFAULT '',
        annual_income VARCHAR(64) NOT NULL DEFAULT '',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (customer_id)
    ) DEFAULT CHARSET=utf8mb4
    """,
    # 对话记录表
    """
    CREATE TABLE IF NOT EXISTS conversations (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        thread_id VARCHAR(128) NOT NULL,
        customer_id VARCHAR(64) NULL,
        role VARCHAR(20) NOT NULL,
        content LONGTEXT NOT NULL,
        processing_mode VARCHAR(64) NOT NULL DEFAULT '',
        tab_type VARCHAR(32) NOT NULL DEFAULT 'fund-qa',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_conv_thread (thread_id),
        KEY idx_conv_customer (customer_id),
        CONSTRAINT chk_conv_role CHECK (role IN ('user', 'assistant', 'system'))
    ) DEFAULT CHARSET=utf8mb4
    """,
    # 投研报告表
    """
    CREATE TABLE IF NOT EXISTS research_reports (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        topic VARCHAR(255) NOT NULL,
        industry VARCHAR(32) NOT NULL DEFAULT '综合',
        horizon VARCHAR(32) NOT NULL DEFAULT '中期',
        report_content LONGTEXT NOT NULL,
        owner_scope CHAR(32) NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'completed',
        error LONGTEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_report_topic (topic(191))
    ) DEFAULT CHARSET=utf8mb4
    """,
    # 恐惧贪婪指数每日结果表（方案B：5因子得分 + 原始指标 + HTML/CSV 快照）
    """
    CREATE TABLE IF NOT EXISTS fear_greed_daily (
        trade_date DATE NOT NULL,
        fgi DECIMAL(6,2) NOT NULL,
        label VARCHAR(16) NOT NULL DEFAULT '',
        emoji VARCHAR(16) NOT NULL DEFAULT '',
        score_volume DECIMAL(6,2) NULL,
        score_erp DECIMAL(6,2) NULL,
        score_strength DECIMAL(6,2) NULL,
        score_safehaven DECIMAL(6,2) NULL,
        score_margin DECIMAL(6,2) NULL,
        erp DECIMAL(10,4) NULL,
        margin_ratio_pct DECIMAL(10,4) NULL,
        amount_yi DECIMAL(16,2) NULL,
        amount_ma20_yi DECIMAL(16,2) NULL,
        high_pct DECIMAL(10,4) NULL,
        safehaven_pct DECIMAL(10,4) NULL,
        close DECIMAL(12,4) NULL,
        html_content LONGTEXT NULL,
        csv_content LONGTEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (trade_date)
    ) DEFAULT CHARSET=utf8mb4
    """,
    # 智能体集成注册表（agent-server 动态工具来源：HTTP 工具 / MCP Server）
    """
    CREATE TABLE IF NOT EXISTS agent_integrations (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        name VARCHAR(64) NOT NULL,
        type VARCHAR(16) NOT NULL,
        label VARCHAR(100) NOT NULL DEFAULT '',
        description TEXT NULL,
        enabled TINYINT NOT NULL DEFAULT 1,
        config LONGTEXT NOT NULL,
        tool_count INT NOT NULL DEFAULT 0,
        last_tested_at DATETIME NULL,
        last_test_status VARCHAR(16) NULL,
        last_test_message VARCHAR(500) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_integration_name (name),
        CONSTRAINT chk_integration_type CHECK (type IN ('http', 'mcp'))
    ) DEFAULT CHARSET=utf8mb4
    """,
    # 统一埋点事件表（前端上报，如报告页点击/关闭；身份提供方无关）
    """
    CREATE TABLE IF NOT EXISTS track_events (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        event_type VARCHAR(32) NOT NULL,
        event_key VARCHAR(64) NOT NULL DEFAULT '',
        provider VARCHAR(32) NOT NULL DEFAULT '',
        user_id VARCHAR(64) NULL,
        user_name VARCHAR(128) NULL,
        session_id VARCHAR(64) NULL,
        ip VARCHAR(45) NULL,
        user_agent VARCHAR(512) NULL,
        extra LONGTEXT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_te_type_key (event_type, event_key),
        KEY idx_te_user (provider, user_id),
        KEY idx_te_created (created_at)
    ) DEFAULT CHARSET=utf8mb4
    """,
]


def _ensure_database():
    """若目标库不存在则自动创建（OceanBase MySQL 租户内需具备建库权限）"""
    db_name = (settings.ob_database or "").strip().strip("`")
    if not db_name:
        raise RuntimeError("未配置 OceanBase 目标数据库（OB_DATABASE）")
    bootstrap = pymysql.connect(
        host=settings.ob_host,
        port=int(settings.ob_port),
        user=settings.ob_user,
        password=settings.ob_password,
        database=None,
        charset="utf8mb4",
        autocommit=True,
        connect_timeout=10,
    )
    try:
        with bootstrap.cursor() as cur:
            cur.execute(
                "CREATE DATABASE IF NOT EXISTS `%s` DEFAULT CHARACTER SET utf8mb4" % db_name
            )
    finally:
        bootstrap.close()


def init_db():
    """初始化数据库与表结构（幂等，可重复调用）"""
    _ensure_database()
    conn = _acquire()
    try:
        with conn.cursor() as cur:
            for ddl in _SCHEMA_STATEMENTS:
                cur.execute(ddl)
        columns = _fetch_all(conn, "SHOW COLUMNS FROM research_reports LIKE 'owner_scope'")
        if not columns:
            try:
                _execute(conn, "ALTER TABLE research_reports ADD COLUMN owner_scope CHAR(32) NULL")
            except pymysql.MySQLError as error:
                if error.args[0] != 1060:  # 另一个应用实例可能已添加同一列
                    raise
        logger.info("OceanBase 数据库表初始化完成: %s@%s/%s",
                    settings.ob_host, settings.ob_port, settings.ob_database)
    finally:
        release_connection(conn)


def _insert_default_profiles():
    """插入默认客户画像（仅在表为空时执行）"""
    conn = _acquire()
    try:
        row = _fetch_one(conn, "SELECT COUNT(*) AS cnt FROM customer_profiles")
        if row and row.get("cnt", 0) > 0:
            return
        defaults: List[Tuple] = [
            ("customer1", "张三", "平衡型", "一般", "中期", "50-100万", "科技,消费", 35, "工程师", "30-50万"),
            ("customer2", "李四", "进取型", "丰富", "长期", "100万以上", "科技,新能源,医药", 42, "企业高管", "100万以上"),
        ]
        _executemany(
            conn,
            "INSERT INTO customer_profiles (customer_id, name, risk_tolerance, investment_experience, "
            "investment_horizon, investment_amount, focus_sectors, age, occupation, annual_income) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
            defaults,
        )
        logger.info("默认客户画像已插入")
    finally:
        release_connection(conn)


# ========== 底层执行助手（统一序列化 DATETIME -> str，与旧 SQLite 输出格式一致） ==========

def _to_scalar(value: Any) -> Any:
    """将 MySQL 返回的 DATETIME/日期等对象转为与原 SQLite 一致的字符串格式"""
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, (date, dtime)):
        return str(value)
    if isinstance(value, Decimal):
        return float(value)
    return value


def _clean_row(row: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    return {k: _to_scalar(v) for k, v in row.items()} if row else None


def _fetch_one(conn, sql: str, params: tuple = ()) -> Optional[Dict[str, Any]]:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return _clean_row(cur.fetchone())


def _fetch_all(conn, sql: str, params: tuple = ()) -> List[Dict[str, Any]]:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        rows = cur.fetchall()
    return [_clean_row(r) for r in rows]


def _execute(conn, sql: str, params: tuple = ()) -> int:
    """执行写操作，返回受影响行数"""
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.rowcount


def _execute_lastid(conn, sql: str, params: tuple = ()) -> int:
    """执行 INSERT 并返回自增主键"""
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.lastrowid


def _executemany(conn, sql: str, seq: list) -> None:
    with conn.cursor() as cur:
        cur.executemany(sql, seq)


# ========== 数据库健康检查（供系统监控端点使用） ==========

def check_connection() -> bool:
    """探测数据库连通性（SELECT 1）"""
    conn = None
    try:
        conn = _acquire()
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchone()
        return True
    except Exception as e:
        logger.error("OceanBase 连通性检查失败: %s", e)
        return False
    finally:
        release_connection(conn)


def get_database_size_mb() -> float:
    """估算当前数据库占用空间（MB）。统计不可用时返回 0.0"""
    conn = None
    try:
        conn = _acquire()
        row = _fetch_one(
            conn,
            "SELECT COALESCE(SUM(data_length + index_length), 0) AS total_bytes "
            "FROM information_schema.tables WHERE table_schema = %s",
            (settings.ob_database,),
        )
        total_bytes = row.get("total_bytes", 0) if row else 0
        return round(float(total_bytes) / (1024 * 1024), 2)
    except Exception as e:
        logger.debug("获取数据库大小失败（忽略）: %s", e)
        return 0.0
    finally:
        release_connection(conn)


# ========== 客户画像CRUD ==========

def get_all_profiles() -> List[Dict[str, Any]]:
    """获取所有客户画像"""
    conn = _acquire()
    try:
        identity = current_identity.get()
        if identity is None:
            return _fetch_all(conn, "SELECT * FROM customer_profiles WHERE customer_id NOT LIKE %s ORDER BY created_at DESC",
                              (MANAGED_PREFIX + "%",))
        profiles = _fetch_all(conn, "SELECT * FROM customer_profiles WHERE customer_id LIKE %s ORDER BY created_at DESC",
                              (identity.prefix + "%",))
        for profile in profiles:
            profile["customer_id"] = profile["customer_id"].removeprefix(identity.prefix)
        return profiles
    finally:
        release_connection(conn)


def get_profile(customer_id: str) -> Optional[Dict[str, Any]]:
    """获取指定客户画像"""
    conn = _acquire()
    try:
        profile = _fetch_one(conn, "SELECT * FROM customer_profiles WHERE customer_id=%s", (scoped_customer_id(customer_id),))
        if profile:
            profile["customer_id"] = customer_id
        return profile
    finally:
        release_connection(conn)


def create_profile(profile: Dict[str, Any]) -> Dict[str, Any]:
    """创建客户画像"""
    conn = _acquire()
    try:
        _execute(
            conn,
            "INSERT INTO customer_profiles (customer_id, name, risk_tolerance, investment_experience, "
            "investment_horizon, investment_amount, focus_sectors, age, occupation, annual_income) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
            (
                scoped_customer_id(profile["customer_id"]), profile["name"],
                profile.get("risk_tolerance", "平衡型"),
                profile.get("investment_experience", "一般"),
                profile.get("investment_horizon", "中期"),
                profile.get("investment_amount", "50-100万"),
                profile.get("focus_sectors", "科技,消费"),
                profile.get("age", 35),
                profile.get("occupation", ""),
                profile.get("annual_income", ""),
            ),
        )
        saved = _fetch_one(conn, "SELECT * FROM customer_profiles WHERE customer_id=%s",
                           (scoped_customer_id(profile["customer_id"]),))
        if saved:
            saved["customer_id"] = profile["customer_id"]
        return saved or profile
    finally:
        release_connection(conn)


def update_profile(customer_id: str, profile: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """更新客户画像"""
    conn = _acquire()
    try:
        _execute(
            conn,
            "UPDATE customer_profiles SET name=%s, risk_tolerance=%s, investment_experience=%s, "
            "investment_horizon=%s, investment_amount=%s, focus_sectors=%s, age=%s, occupation=%s, "
            "annual_income=%s, updated_at=NOW() WHERE customer_id=%s",
            (
                profile.get("name", ""),
                profile.get("risk_tolerance", "平衡型"),
                profile.get("investment_experience", "一般"),
                profile.get("investment_horizon", "中期"),
                profile.get("investment_amount", "50-100万"),
                profile.get("focus_sectors", "科技,消费"),
                profile.get("age", 35),
                profile.get("occupation", ""),
                profile.get("annual_income", ""),
                scoped_customer_id(customer_id),
            ),
        )
        profile = _fetch_one(conn, "SELECT * FROM customer_profiles WHERE customer_id=%s", (scoped_customer_id(customer_id),))
        if profile:
            profile["customer_id"] = customer_id
        return profile
    finally:
        release_connection(conn)


def delete_profile(customer_id: str) -> bool:
    """删除客户画像"""
    conn = _acquire()
    try:
        return _execute(conn, "DELETE FROM customer_profiles WHERE customer_id=%s", (scoped_customer_id(customer_id),)) > 0
    finally:
        release_connection(conn)


# ========== 对话记录 ==========

def save_conversation(
    thread_id: str,
    role: str,
    content: str,
    customer_id: Optional[str] = None,
    processing_mode: str = "",
    tab_type: str = "fund-qa"
):
    """保存一条对话记录"""
    conn = _acquire()
    try:
        _execute(
            conn,
            "INSERT INTO conversations (thread_id, customer_id, role, content, processing_mode, tab_type) "
            "VALUES (%s,%s,%s,%s,%s,%s)",
            (thread_id, customer_id, role, content, processing_mode, tab_type),
        )
    finally:
        release_connection(conn)


def get_conversation_history(thread_id: str, limit: int = 50) -> List[Dict[str, Any]]:
    """获取对话历史"""
    if not can_access_conversation(thread_id):
        return []
    conn = _acquire()
    try:
        return _fetch_all(
            conn,
            "SELECT * FROM conversations WHERE thread_id=%s ORDER BY created_at ASC, id ASC LIMIT %s",
            (thread_id, limit),
        )
    finally:
        release_connection(conn)


def get_all_threads(limit: int = 50, offset: int = 0) -> List[Dict[str, Any]]:
    """获取当前用户有权阅读的对话摘要。"""
    identity = current_identity.get()
    if identity is None:
        scope_sql, scope_params = "c1.thread_id NOT LIKE %s", (MANAGED_PREFIX + "%",)
    else:
        tabs = sorted(identity.tabs & CHAT_TABS)
        if not tabs:
            return []
        placeholders = ",".join(["%s"] * len(tabs))
        scope_sql = f"c1.thread_id LIKE %s AND c1.tab_type IN ({placeholders})"
        scope_params = (identity.prefix + "%", *tabs)
    conn = _acquire()
    try:
        return _fetch_all(
            conn,
            "SELECT c1.thread_id, c1.customer_id, c1.tab_type, "
            "MIN(c1.created_at) AS started_at, MAX(c1.created_at) AS last_active, "
            "COUNT(*) AS message_count, "
            "(SELECT c2.content FROM conversations c2 "
            " WHERE c2.thread_id = c1.thread_id AND c2.role = 'user' "
            " ORDER BY c2.created_at ASC, c2.id ASC LIMIT 1) AS first_message "
            "FROM conversations c1 "
            f"WHERE {scope_sql} "
            "GROUP BY c1.thread_id, c1.customer_id, c1.tab_type "
            "ORDER BY last_active DESC LIMIT %s OFFSET %s",
            (*scope_params, limit, offset),
        )
    finally:
        release_connection(conn)


def delete_thread(thread_id: str) -> bool:
    """
    删除指定线程的所有对话记录
    :param thread_id: 线程ID
    :return: 是否成功删除
    """
    if not can_access_conversation(thread_id):
        return False
    conn = _acquire()
    try:
        deleted = _execute(conn, "DELETE FROM conversations WHERE thread_id = %s", (thread_id,)) > 0
        if deleted:
            logger.info("已删除对话线程: %s", thread_id)
        return deleted
    except Exception as e:
        logger.error("删除对话线程失败: %s", str(e))
        return False
    finally:
        release_connection(conn)


# ========== 投研报告 ==========

def save_report(topic: str, report: str, industry: str = "综合", horizon: str = "中期",
                status: str = "completed", error: Optional[str] = None) -> int:
    """保存投研报告，返回报告ID"""
    identity = current_identity.get()
    conn = _acquire()
    try:
        return _execute_lastid(
            conn,
            "INSERT INTO research_reports (topic, industry, horizon, report_content, status, error, owner_scope) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s)",
            (topic, industry, horizon, report, status, error, identity.scope if identity else None),
        )
    finally:
        release_connection(conn)


def get_reports(limit: int = 20) -> List[Dict[str, Any]]:
    """获取当前用户的最近投研报告列表"""
    identity = current_identity.get()
    conn = _acquire()
    try:
        return _fetch_all(
            conn,
            "SELECT id, topic, industry, horizon, status, created_at "
            "FROM research_reports WHERE owner_scope <=> %s ORDER BY created_at DESC LIMIT %s",
            (identity.scope if identity else None, limit),
        )
    finally:
        release_connection(conn)


def get_report(report_id: int) -> Optional[Dict[str, Any]]:
    """获取当前用户的指定报告完整内容"""
    identity = current_identity.get()
    conn = _acquire()
    try:
        return _fetch_one(conn, "SELECT * FROM research_reports WHERE id=%s AND owner_scope <=> %s",
                          (report_id, identity.scope if identity else None))
    finally:
        release_connection(conn)


# ========== 用户认证CRUD ==========

def create_user(username: str, password_hash: str, display_name: str = "", email: str = "") -> Optional[Dict[str, Any]]:
    """
    创建新用户
    :param username: 用户名
    :param password_hash: bcrypt哈希密码
    :param display_name: 显示名称
    :param email: 邮箱
    :return: 创建的用户信息，用户名已存在则返回None
    """
    conn = _acquire()
    try:
        _execute(
            conn,
            "INSERT INTO users (username, password_hash, display_name, email) VALUES (%s,%s,%s,%s)",
            (username, password_hash, display_name, email),
        )
        return _fetch_one(
            conn,
            "SELECT id, username, display_name, email, role, created_at FROM users WHERE username=%s",
            (username,),
        )
    except pymysql.err.IntegrityError:
        logger.warning("用户名已存在: %s", username)
        return None
    finally:
        release_connection(conn)


def get_user_by_username(username: str) -> Optional[Dict[str, Any]]:
    """根据用户名获取用户信息（含密码哈希）"""
    conn = _acquire()
    try:
        return _fetch_one(
            conn, "SELECT * FROM users WHERE username=%s AND is_active=1", (username,))
    finally:
        release_connection(conn)


def get_user_by_id(user_id: int) -> Optional[Dict[str, Any]]:
    """根据用户ID获取用户公开信息"""
    conn = _acquire()
    try:
        return _fetch_one(
            conn,
            "SELECT id, username, display_name, email, role, created_at "
            "FROM users WHERE id=%s AND is_active=1",
            (user_id,),
        )
    finally:
        release_connection(conn)


def update_user(user_id: int, **kwargs) -> bool:
    """
    更新用户信息
    :param user_id: 用户ID
    :param kwargs: 要更新的字段
    :return: 是否更新成功
    """
    allowed = {'display_name', 'email', 'password_hash', 'is_active'}
    updates = {k: v for k, v in kwargs.items() if k in allowed}
    if not updates:
        return False
    set_clause = ", ".join(f"{k}=%s" for k in updates)
    values: List[Any] = list(updates.values()) + [user_id]
    conn = _acquire()
    try:
        _execute(conn, f"UPDATE users SET {set_clause}, updated_at=NOW() WHERE id=%s", tuple(values))
        return True
    finally:
        release_connection(conn)


# ========== 恐惧贪婪指数每日结果 ==========

# 列表/详情默认查询列（不含 HTML/CSV 大字段）
_FGI_COLUMNS = (
    "trade_date, fgi, label, emoji, "
    "score_volume, score_erp, score_strength, score_safehaven, score_margin, "
    "erp, margin_ratio_pct, amount_yi, amount_ma20_yi, high_pct, safehaven_pct, close, "
    "created_at, updated_at"
)

# 按交易日去重覆盖（存在则更新），保证每日仅保留一份最新结果
_FGI_UPSERT_SQL = (
    "INSERT INTO fear_greed_daily (trade_date, fgi, label, emoji, "
    "score_volume, score_erp, score_strength, score_safehaven, score_margin, "
    "erp, margin_ratio_pct, amount_yi, amount_ma20_yi, high_pct, safehaven_pct, close, "
    "html_content, csv_content) "
    "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
    "ON DUPLICATE KEY UPDATE "
    "fgi=VALUES(fgi), label=VALUES(label), emoji=VALUES(emoji), "
    "score_volume=VALUES(score_volume), score_erp=VALUES(score_erp), "
    "score_strength=VALUES(score_strength), score_safehaven=VALUES(score_safehaven), "
    "score_margin=VALUES(score_margin), erp=VALUES(erp), "
    "margin_ratio_pct=VALUES(margin_ratio_pct), amount_yi=VALUES(amount_yi), "
    "amount_ma20_yi=VALUES(amount_ma20_yi), high_pct=VALUES(high_pct), "
    "safehaven_pct=VALUES(safehaven_pct), close=VALUES(close), "
    "html_content=VALUES(html_content), csv_content=VALUES(csv_content), "
    "updated_at=NOW()"
)


def save_fear_greed_daily(record: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """
    保存（或按 trade_date 覆盖）某日的恐惧贪婪指数结果。

    :param record: 需包含 trade_date / fgi，可选 label/emoji/5因子得分/原始指标/html_content/csv_content
    :return: 入库后的记录（不含 HTML/CSV 大字段）
    """
    conn = _acquire()
    try:
        _execute(conn, _FGI_UPSERT_SQL, (
            record["trade_date"], record["fgi"], record.get("label", ""), record.get("emoji", ""),
            record.get("score_volume"), record.get("score_erp"), record.get("score_strength"),
            record.get("score_safehaven"), record.get("score_margin"),
            record.get("erp"), record.get("margin_ratio_pct"), record.get("amount_yi"),
            record.get("amount_ma20_yi"), record.get("high_pct"), record.get("safehaven_pct"),
            record.get("close"), record.get("html_content"), record.get("csv_content"),
        ))
        return _fetch_one(
            conn,
            f"SELECT {_FGI_COLUMNS} FROM fear_greed_daily WHERE trade_date=%s",
            (record["trade_date"],),
        )
    finally:
        release_connection(conn)


def get_fear_greed_daily(trade_date: str, include_content: bool = False) -> Optional[Dict[str, Any]]:
    """按交易日获取恐惧贪婪指数结果；include_content=True 时附带 HTML/CSV 快照"""
    conn = _acquire()
    try:
        cols = _FGI_COLUMNS + (", html_content, csv_content" if include_content else "")
        return _fetch_one(
            conn,
            f"SELECT {cols} FROM fear_greed_daily WHERE trade_date=%s",
            (trade_date,),
        )
    finally:
        release_connection(conn)


def get_latest_fear_greed_daily(include_content: bool = False) -> Optional[Dict[str, Any]]:
    """获取最新交易日的恐惧贪婪指数结果；include_content=True 时附带 HTML/CSV 快照"""
    conn = _acquire()
    try:
        cols = _FGI_COLUMNS + (", html_content, csv_content" if include_content else "")
        return _fetch_one(
            conn,
            f"SELECT {cols} FROM fear_greed_daily ORDER BY trade_date DESC LIMIT 1",
        )
    finally:
        release_connection(conn)


def list_fear_greed_daily(limit: int = 60) -> List[Dict[str, Any]]:
    """获取恐惧贪婪指数历史记录列表（按交易日倒序，不含 HTML/CSV 大字段）"""
    conn = _acquire()
    try:
        return _fetch_all(
            conn,
            f"SELECT {_FGI_COLUMNS} FROM fear_greed_daily ORDER BY trade_date DESC LIMIT %s",
            (limit,),
        )
    finally:
        release_connection(conn)


# ========== 统一埋点事件 ==========

def insert_track_event(
    event_type: str,
    event_key: str = "",
    provider: Optional[str] = None,
    user_id: Optional[str] = None,
    user_name: Optional[str] = None,
    session_id: Optional[str] = None,
    ip: Optional[str] = None,
    user_agent: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> int:
    """
    写入一条埋点事件，返回事件 ID。

    :param event_type: 事件类型（如 report_view / report_close）
    :param event_key: 业务键（如交易日 trade_date、报告 ID）
    :param provider: 身份提供方（如 wework / custom），空=匿名
    :param user_id: 提供方内用户唯一标识（OAuth code 换取或前端直接上报）
    :param user_name: 用户展示名（可选）
    :param session_id: 前端会话 ID（同一用户多次打开页面共享）
    :param ip / user_agent: 客户端信息
    :param extra: 附加数据（JSON 序列化存储，如停留时长）
    """
    conn = _acquire()
    try:
        extra_json = json.dumps(extra, ensure_ascii=False) if extra else None
        return _execute_lastid(
            conn,
            "INSERT INTO track_events (event_type, event_key, provider, user_id, user_name, "
            "session_id, ip, user_agent, extra) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
            (event_type, event_key, provider or "", user_id, user_name,
             session_id, ip, user_agent, extra_json),
        )
    finally:
        release_connection(conn)


def get_track_events(
    event_type: Optional[str] = None,
    event_key: Optional[str] = None,
    provider: Optional[str] = None,
    limit: int = 100,
    offset: int = 0,
) -> List[Dict[str, Any]]:
    """查询埋点事件列表（按 ID 倒序，支持按事件类型/业务键/身份提供方过滤，extra 反序列化为 dict）"""
    conn = _acquire()
    try:
        where, params = [], []
        if event_type:
            where.append("event_type=%s")
            params.append(event_type)
        if event_key:
            where.append("event_key=%s")
            params.append(event_key)
        if provider:
            where.append("provider=%s")
            params.append(provider)
        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        params.extend([limit, offset])
        rows = _fetch_all(
            conn,
            f"SELECT * FROM track_events{where_sql} ORDER BY id DESC LIMIT %s OFFSET %s",
            tuple(params),
        )
        for r in rows:
            if r.get("extra"):
                try:
                    r["extra"] = json.loads(r["extra"])
                except (TypeError, ValueError):
                    pass
        return rows
    finally:
        release_connection(conn)


def get_track_stats(
    event_type: str,
    event_key: Optional[str] = None,
    provider: Optional[str] = None,
) -> Dict[str, Any]:
    """
    统计指定事件的 PV / UV。
    UV 按 (provider, user_id) 组合键去重，匿名事件按 ip、再按 session_id 兜底。
    """
    conn = _acquire()
    try:
        where, params = ["event_type=%s"], [event_type]
        if event_key:
            where.append("event_key=%s")
            params.append(event_key)
        if provider:
            where.append("provider=%s")
            params.append(provider)
        row = _fetch_one(
            conn,
            "SELECT COUNT(*) AS pv, "
            "COUNT(DISTINCT COALESCE("
            "  CASE WHEN user_id IS NOT NULL AND user_id != '' THEN CONCAT_WS(':', provider, user_id) END, "
            "  ip, session_id)) AS uv "
            "FROM track_events WHERE " + " AND ".join(where),
            tuple(params),
        )
        return row or {"pv": 0, "uv": 0}
    finally:
        release_connection(conn)


def _migrate_track_events():
    """
    track_events 结构迁移（幂等）：v1 的企微专用列 wework_userid/wework_openid
    迁移为通用列 provider/user_id/user_name。表不存在或已是新结构时跳过。
    """
    conn = _acquire()
    try:
        try:
            row = _fetch_one(conn, "SHOW COLUMNS FROM track_events LIKE 'wework_userid'")
        except Exception:
            return  # 表尚未创建，走新建 DDL 即可
        if not row:
            return  # 已是新结构
        with conn.cursor() as cur:
            cur.execute("ALTER TABLE track_events CHANGE COLUMN wework_userid user_id VARCHAR(64) NULL")
            cur.execute(
                "ALTER TABLE track_events "
                "ADD COLUMN provider VARCHAR(32) NOT NULL DEFAULT 'wework' AFTER event_key, "
                "ADD COLUMN user_name VARCHAR(128) NULL AFTER user_id"
            )
            cur.execute("UPDATE track_events SET user_id = wework_openid WHERE user_id IS NULL")
            cur.execute("ALTER TABLE track_events DROP COLUMN wework_openid")
        logger.info("track_events 已迁移为通用埋点结构（provider/user_id/user_name）")
    finally:
        release_connection(conn)


# ========== 智能体集成注册表（agent-server 动态工具来源） ==========

# 集成列表默认查询列（config 为 JSON 字符串，读取时反序列化）
_INTEGRATION_COLUMNS = (
    "id, name, type, label, description, enabled, config, tool_count, "
    "last_tested_at, last_test_status, last_test_message, created_at, updated_at"
)


def _decode_integration_row(row: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """将 agent_integrations 行的 config JSON 字符串反序列化为 dict"""
    if not row:
        return None
    if row.get("config"):
        try:
            row["config"] = json.loads(row["config"])
        except (TypeError, ValueError):
            row["config"] = {}
    else:
        row["config"] = {}
    return row


def list_integrations(enabled_only: bool = False) -> List[Dict[str, Any]]:
    """获取集成列表（config 反序列化为 dict）"""
    conn = _acquire()
    try:
        where = " WHERE enabled=1" if enabled_only else ""
        rows = _fetch_all(
            conn,
            f"SELECT {_INTEGRATION_COLUMNS} FROM agent_integrations{where} "
            "ORDER BY type ASC, name ASC",
        )
        return [r for r in (_decode_integration_row(r) for r in rows) if r]
    finally:
        release_connection(conn)


def get_integration(name: str) -> Optional[Dict[str, Any]]:
    """按名称获取单个集成"""
    conn = _acquire()
    try:
        row = _fetch_one(
            conn,
            f"SELECT {_INTEGRATION_COLUMNS} FROM agent_integrations WHERE name=%s",
            (name,),
        )
        return _decode_integration_row(row)
    finally:
        release_connection(conn)


def create_integration(integration: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """
    创建集成。name 唯一，冲突返回 None。
    :param integration: name/type/label/description/enabled/config（dict，内部 JSON 序列化）
    """
    conn = _acquire()
    try:
        _execute(
            conn,
            "INSERT INTO agent_integrations (name, type, label, description, enabled, config) "
            "VALUES (%s,%s,%s,%s,%s,%s)",
            (
                integration["name"], integration["type"],
                integration.get("label", "") or "",
                integration.get("description") or None,
                1 if integration.get("enabled", True) else 0,
                json.dumps(integration.get("config") or {}, ensure_ascii=False),
            ),
        )
        return get_integration(integration["name"])
    except pymysql.err.IntegrityError:
        logger.warning("集成名称已存在: %s", integration["name"])
        return None
    finally:
        release_connection(conn)


def update_integration(name: str, integration: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """更新集成（按 name 定位；type 不可变更）"""
    conn = _acquire()
    try:
        affected = _execute(
            conn,
            "UPDATE agent_integrations SET label=%s, description=%s, enabled=%s, config=%s, "
            "tool_count=0, last_tested_at=NULL, last_test_status=NULL, last_test_message=NULL, "
            "updated_at=NOW() WHERE name=%s",
            (
                integration.get("label", "") or "",
                integration.get("description") or None,
                1 if integration.get("enabled", True) else 0,
                json.dumps(integration.get("config") or {}, ensure_ascii=False),
                name,
            ),
        )
        if affected == 0:
            return None
        return get_integration(name)
    finally:
        release_connection(conn)


def set_integration_enabled(name: str, enabled: bool) -> bool:
    """快速启停集成（不清除测试状态）"""
    conn = _acquire()
    try:
        return _execute(
            conn,
            "UPDATE agent_integrations SET enabled=%s, updated_at=NOW() WHERE name=%s",
            (1 if enabled else 0, name),
        ) > 0
    finally:
        release_connection(conn)


def delete_integration(name: str) -> bool:
    """删除集成"""
    conn = _acquire()
    try:
        return _execute(conn, "DELETE FROM agent_integrations WHERE name=%s", (name,)) > 0
    finally:
        release_connection(conn)


def update_integration_test_result(
    name: str, status: str, message: str = "", tool_count: int = 0
) -> bool:
    """回写集成测试连接结果（agent-server 测试完成后调用）"""
    conn = _acquire()
    try:
        return _execute(
            conn,
            "UPDATE agent_integrations SET last_tested_at=NOW(), last_test_status=%s, "
            "last_test_message=%s, tool_count=%s, updated_at=NOW() WHERE name=%s",
            (status, message[:500] if message else None, tool_count, name),
        ) > 0
    finally:
        release_connection(conn)


# 默认种子集成：与 agent-server 原内置 5 个 HTTP 工具一一对应（表为空时插入）
_DEFAULT_INTEGRATIONS: List[Dict[str, Any]] = [
    {
        "name": "fund_qa",
        "type": "http",
        "label": "基金规则问答",
        "description": "私募基金运作指引问答：合规规则、监管规定、募集设立、信息披露、投资范围、费用结构、退出清算等。输入用户关于私募基金的问题，返回权威解答。",
        "enabled": True,
        "config": {
            "endpoint": "/api/v1/fund-qa",
            "method": "POST",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "用户关于私募基金的问题"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "name": "research",
        "type": "http",
        "label": "投研分析",
        "description": "深度投研分析：行业研究、投资报告生成、策略分析。五阶段流程（感知→建模→推理→决策→报告），耗时较长（10-25秒），适合需要深度分析的场景。",
        "enabled": True,
        "config": {
            "endpoint": "/api/v1/research",
            "method": "POST",
            "parameters": {
                "type": "object",
                "properties": {
                    "topic": {"type": "string", "description": "研究主题，如\"新能源汽车行业投资机会\""},
                    "industry": {"type": "string", "description": "行业焦点，如\"电动汽车制造\"（可选）"},
                    "horizon": {"type": "string", "description": "投资时间范围：短期/中期/长期，默认中期（可选）"},
                },
                "required": ["topic"],
            },
            "defaults": {"industry": "综合", "horizon": "中期"},
        },
    },
    {
        "name": "wealth_advisor",
        "type": "http",
        "label": "财富顾问",
        "description": "财富顾问：投资规划、组合调整建议、个性化财富管理咨询。支持多轮对话上下文。",
        "enabled": True,
        "config": {
            "endpoint": "/api/v1/wealth-advisor",
            "method": "POST",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "用户的财富管理咨询问题"},
                    "customer_id": {"type": "string", "description": "客户画像ID，默认 customer1（平衡型）（可选）"},
                },
                "required": ["query"],
            },
            "defaults": {"customer_id": "customer1"},
        },
    },
    {
        "name": "wealth_kb",
        "type": "http",
        "label": "财富知识库",
        "description": "财富知识库检索：金融概念解释、产品知识、百科式问答（ETF、基金类型、投资策略等）。",
        "enabled": True,
        "config": {
            "endpoint": "/api/v1/wealth-kb",
            "method": "POST",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "要检索的金融概念或知识问题"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "name": "finance_data",
        "type": "http",
        "label": "金融数据",
        "description": "实时金融数据查询：股票行情、指数、财务指标（市盈率/ROE等）、宏观指标（GDP/CPI/利率）、最新资讯。任何涉及具体数据的问题都应先调用此工具。",
        "enabled": True,
        "config": {
            "endpoint": "/api/v1/finance-data",
            "method": "POST",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "数据查询请求，如\"上证指数最新行情\"、\"贵州茅台市盈率\""},
                },
                "required": ["query"],
            },
        },
    },
]


def _insert_default_integrations():
    """插入默认集成（仅在 agent_integrations 表为空时执行）"""
    conn = _acquire()
    try:
        row = _fetch_one(conn, "SELECT COUNT(*) AS cnt FROM agent_integrations")
        if row and row.get("cnt", 0) > 0:
            return
        for item in _DEFAULT_INTEGRATIONS:
            _execute(
                conn,
                "INSERT INTO agent_integrations (name, type, label, description, enabled, config) "
                "VALUES (%s,%s,%s,%s,%s,%s)",
                (
                    item["name"], item["type"], item["label"], item["description"],
                    1 if item["enabled"] else 0,
                    json.dumps(item["config"], ensure_ascii=False),
                ),
            )
        logger.info("默认智能体集成已插入（%d 个 HTTP 工具）", len(_DEFAULT_INTEGRATIONS))
    finally:
        release_connection(conn)


# ========== 连接池初始化与启动时自动初始化 ==========

# 启动时自动初始化（失败仅告警，不影响进程启动；连接池会在后续调用时按需创建连接）
try:
    init_db()
    _migrate_track_events()
    _insert_default_profiles()
    _insert_default_integrations()
except Exception as e:
    logger.warning("OceanBase 自动初始化失败: %s（请检查 OB_HOST/OB_PORT/OB_USER/OB_PASSWORD/OB_DATABASE 配置）", e)
