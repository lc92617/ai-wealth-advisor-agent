#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
企业微信应用消息客户端

基于官方接口文档封装：https://developer.work.weixin.qq.com/document/path/90236
统一 send() 方法支持全部 12 种消息类型，消息类型通过 msgtype 入参区分，
agent_id 通过入参传入（缺省回退 WEWORK_AGENT_ID 环境变量）。

配置（环境变量或 .env）：
  WEWORK_CORP_ID      - 企业ID（获取 access_token 必需）
  WEWORK_CORP_SECRET  - 应用Secret
  WEWORK_AGENT_ID     - 默认应用AgentId（send 未传 agent_id 时使用）

使用示例：
    from wework_client import get_wework_client
    client = get_wework_client()

    # 文本
    client.send("text", agent_id=1000002, touser="@all", content="你好")

    # Markdown
    client.send("markdown", agent_id=1000002, content="**标题**\\n> 引用")

    # 图片（先上传拿 media_id）
    media_id = client.upload_media("chart.png", "image")
    client.send("image", agent_id=1000002, media_id=media_id)

    # 文本卡片
    client.send("textcard", agent_id=1000002, title="通知",
                description="内容", url="https://example.com")

    # 模板卡片（card 为完整 template_card 结构）
    client.send("template_card", agent_id=1000002, card={
        "card_type": "text_notice",
        "main_title": {"title": "欢迎使用企业微信"},
        "card_action": {"type": 1, "url": "https://work.weixin.qq.com"},
    })
"""

import logging
import os
import time
from typing import Any, Dict, List, Optional

import requests

logger = logging.getLogger(__name__)

# ---- 官方接口地址 ----
WEWORK_API_BASE = "https://qyapi.weixin.qq.com/cgi-bin"
URL_GET_TOKEN = f"{WEWORK_API_BASE}/gettoken"
URL_SEND_MSG = f"{WEWORK_API_BASE}/message/send"
URL_MEDIA_UPLOAD = f"{WEWORK_API_BASE}/media/upload"
URL_MEDIA_UPLOAD_IMG = f"{WEWORK_API_BASE}/media/uploadimg"  # 仅图文消息正文内使用
URL_AUTH_GET_USERINFO = f"{WEWORK_API_BASE}/auth/getuserinfo"  # 网页授权 code 换用户身份

# access_token 失效错误码（获取新 token 后重试一次）
_TOKEN_EXPIRED_CODES = {40014, 42001}

# 各消息类型允许的消息体字段（**body_fields 中传入）
MSG_BODY_FIELDS: Dict[str, List[str]] = {
    "text": ["content", "mentioned_list", "mentioned_mobile_list", "safe"],
    "image": ["media_id", "safe"],
    "voice": ["media_id"],
    "video": ["media_id", "title", "description", "safe"],
    "file": ["media_id", "safe"],
    "textcard": ["title", "description", "url", "btntxt"],
    "news": ["articles"],
    "mpnews": ["articles", "safe"],
    "markdown": ["content"],
    "miniprogram_notice": [
        "appid", "title", "page", "description",
        "emphasis_first_item", "content_item", "pic_media_id",
    ],
    "taskcard": ["title", "description", "url", "task_id", "btn", "enable_jump"],
    "template_card": ["card"],
}

# 各消息类型必填的消息体字段
MSG_REQUIRED_FIELDS: Dict[str, List[str]] = {
    "text": ["content"],
    "image": ["media_id"],
    "voice": ["media_id"],
    "video": ["media_id"],
    "file": ["media_id"],
    "textcard": ["title", "description", "url"],
    "news": ["articles"],
    "mpnews": ["articles"],
    "markdown": ["content"],
    "miniprogram_notice": ["appid", "title"],
    "taskcard": ["title", "description", "url", "task_id", "btn"],
    "template_card": ["card"],
}

# 支持的消息类型（即 MSG_BODY_FIELDS 的键）
MSG_TYPES = tuple(MSG_BODY_FIELDS.keys())


class WeworkError(Exception):
    """企业微信接口调用异常（携带 errcode / errmsg）"""

    def __init__(self, errcode: int, errmsg: str):
        self.errcode = errcode
        self.errmsg = errmsg
        super().__init__(f"[WeWork] errcode={errcode} errmsg={errmsg}")


class WeworkClient:
    """
    企业微信应用消息客户端

    - 统一 send() 方法，msgtype / agent_id 通过入参区分
    - 自动获取并缓存 access_token（提前 120 秒刷新，失效自动重试）
    - 支持全部 12 种应用消息类型
    - 支持媒体文件上传（图片/语音/视频/文件）
    """

    def __init__(
        self,
        corp_id: Optional[str] = None,
        corp_secret: Optional[str] = None,
        agent_id: Optional[int] = None,
        timeout: int = 15,
    ):
        """
        :param corp_id: 企业ID，缺省读 WEWORK_CORP_ID
        :param corp_secret: 应用Secret，缺省读 WEWORK_CORP_SECRET
        :param agent_id: 默认应用AgentId（send 未传 agent_id 时使用），
                         缺省读 WEWORK_AGENT_ID
        :param timeout: HTTP 超时（秒）
        """
        self._corp_id = corp_id or os.getenv("WEWORK_CORP_ID", "")
        self._corp_secret = corp_secret or os.getenv("WEWORK_CORP_SECRET", "")
        self._default_agent_id = agent_id or int(os.getenv("WEWORK_AGENT_ID", "0") or 0)
        self._timeout = timeout

        # access_token 缓存
        self._access_token: str = ""
        self._token_expires_at: float = 0.0

        if not (self._corp_id and self._corp_secret):
            logger.warning(
                "[WeWork] 配置不完整：缺少 WEWORK_CORP_ID / WEWORK_CORP_SECRET，"
                "发送消息前请补全配置"
            )

    # ------------------------------------------------------------------
    # access_token 管理
    # ------------------------------------------------------------------
    @property
    def configured(self) -> bool:
        """基础配置是否齐全（企业ID + Secret）"""
        return bool(self._corp_id and self._corp_secret)

    def get_access_token(self, force_refresh: bool = False) -> str:
        """
        获取 access_token（带缓存，提前 120 秒过期）
        :param force_refresh: 强制刷新
        :raises WeworkError: 获取失败
        """
        if not force_refresh and self._access_token and time.time() < self._token_expires_at:
            return self._access_token
        if not (self._corp_id and self._corp_secret):
            raise WeworkError(-1, "缺少 WEWORK_CORP_ID / WEWORK_CORP_SECRET 配置")

        resp = requests.get(
            URL_GET_TOKEN,
            params={"corpid": self._corp_id, "corpsecret": self._corp_secret},
            timeout=self._timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        if data.get("errcode") not in (0, None):
            logger.error("[WeWork] 获取 access_token 失败: %s", data)
            raise WeworkError(data["errcode"], data.get("errmsg", ""))
        self._access_token = data["access_token"]
        self._token_expires_at = time.time() + int(data.get("expires_in", 7200)) - 120
        logger.info("[WeWork] 获取 access_token 成功，有效期至 %.0f", self._token_expires_at)
        return self._access_token

    # ------------------------------------------------------------------
    # 统一发送方法
    # ------------------------------------------------------------------
    def send(
        self,
        msgtype: str,
        agent_id: Optional[int] = None,
        touser: str = "",
        toparty: str = "",
        totag: str = "",
        enable_id_trans: bool = False,
        enable_duplicate_check: bool = False,
        duplicate_check_interval: int = 1800,
        **body_fields,
    ) -> Dict[str, Any]:
        """
        统一发送应用消息（消息类型通过 msgtype 区分）

        :param msgtype: 消息类型，支持：
            text / image / voice / video / file / textcard / news / mpnews /
            markdown / miniprogram_notice / taskcard / template_card
        :param agent_id: 应用AgentId，缺省读 WEWORK_AGENT_ID 环境变量
        :param touser: 接收成员ID列表（"|"分隔，最多1000个，"@all"发全员）
        :param toparty: 接收部门ID列表（"|"分隔，最多100个）
        :param totag: 接收标签ID列表（"|"分隔，最多100个）
        :param enable_id_trans: 是否开启id转译
        :param enable_duplicate_check: 是否开启重复消息检查
        :param duplicate_check_interval: 重复消息检查时间间隔（秒，默认1800）
        :param body_fields: 消息体字段（随 msgtype 而异，见 MSG_BODY_FIELDS）：
            - text:              content(必填), mentioned_list, mentioned_mobile_list, safe
            - image:             media_id(必填), safe
            - voice:             media_id(必填)
            - video:             media_id(必填), title, description, safe
            - file:              media_id(必填), safe
            - textcard:          title(必填), description(必填), url(必填), btntxt
            - news:              articles(必填, 1~8条: title/description/url/picurl)
            - mpnews:            articles(必填, 1~8条: title/thumb_media_id/content...)
            - markdown:          content(必填)
            - miniprogram_notice: appid(必填), title(必填), page, description,
                                  emphasis_first_item, content_item, pic_media_id
            - taskcard:          title(必填), description(必填), url(必填),
                                  task_id(必填), btn(必填), enable_jump
            - template_card:     card(必填, 完整 template_card 结构 dict)
        :return: 接口响应（含 msgid，交互型卡片含 response_code）
        :raises WeworkError: 参数校验失败或发送失败
        """
        # 1. 校验消息类型
        if msgtype not in MSG_BODY_FIELDS:
            raise WeworkError(
                -1, f"不支持的消息类型: {msgtype}，支持: {sorted(MSG_BODY_FIELDS)}"
            )

        # 2. 确定 agent_id
        aid = agent_id if agent_id is not None else self._default_agent_id
        if not aid:
            raise WeworkError(-1, "缺少 agent_id（入参或 WEWORK_AGENT_ID 环境变量）")

        # 3. 校验必填字段
        missing = [f for f in MSG_REQUIRED_FIELDS[msgtype] if not body_fields.get(f)]
        if missing:
            raise WeworkError(-1, f"msgtype={msgtype} 缺少必填字段: {missing}")

        # 4. 校验未知字段（防止拼写错误被静默忽略）
        allowed = MSG_BODY_FIELDS[msgtype]
        unknown = [k for k in body_fields if k not in allowed]
        if unknown:
            raise WeworkError(
                -1, f"msgtype={msgtype} 不支持的字段: {unknown}，允许: {allowed}"
            )

        # 5. 构造消息体（过滤空值）
        body = {k: v for k, v in body_fields.items() if v is not None and v != ""}

        # 6. 接收人默认 @all
        if not (touser or toparty or totag):
            touser = "@all"

        # 7. 组装请求体（template_card 的消息体键为入参 card）
        payload: Dict[str, Any] = {
            "touser": touser,
            "toparty": toparty,
            "totag": totag,
            "msgtype": msgtype,
            "agentid": aid,
            "enable_id_trans": int(enable_id_trans),
            "enable_duplicate_check": int(enable_duplicate_check),
            "duplicate_check_interval": duplicate_check_interval,
        }
        if msgtype == "template_card":
            payload["template_card"] = body["card"]
        else:
            payload[msgtype] = body

        logger.info(
            "[WeWork] 发送消息 | msgtype=%s | agentid=%s | touser=%s",
            msgtype, aid, payload["touser"],
        )
        data = self._post(URL_SEND_MSG, payload)
        logger.info("[WeWork] 发送成功 | msgtype=%s | resp=%s", msgtype, data)
        return data

    # ------------------------------------------------------------------
    # 网页授权（OAuth2 code 换用户身份，用于报告页埋点等场景）
    # ------------------------------------------------------------------
    def get_userinfo_by_code(self, code: str) -> Dict[str, Any]:
        """
        用网页授权 code 换取用户身份（企业成员返回 userid，非企业成员返回 openid）。
        code 一次性且 5 分钟内有效，换取失败抛 WeworkError。

        :param code: 企微 OAuth2 静默授权回跳携带的 code
        :return: {"userid": "..."} 或 {"openid": "..."}（含原始响应字段）
        :raises WeworkError: code 无效/过期或接口调用失败
        """
        token = self.get_access_token()
        resp = requests.get(
            URL_AUTH_GET_USERINFO,
            params={"access_token": token, "code": code},
            timeout=self._timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        if data.get("errcode") not in (0, None):
            logger.warning("[WeWork] code 换取用户信息失败: %s", data)
            raise WeworkError(data["errcode"], data.get("errmsg", ""))
        return data

    # ------------------------------------------------------------------
    # 底层请求
    # ------------------------------------------------------------------
    def _post(self, url: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        """
        POST 请求（token 失效自动刷新重试一次）
        :raises WeworkError: 接口返回非 0 errcode
        """
        for attempt in range(2):
            token = self.get_access_token()
            resp = requests.post(
                url, params={"access_token": token}, json=payload,
                timeout=self._timeout,
            )
            resp.raise_for_status()
            data = resp.json()
            errcode = data.get("errcode", 0)
            if errcode == 0:
                return data
            if errcode in _TOKEN_EXPIRED_CODES and attempt == 0:
                logger.warning("[WeWork] access_token 失效(errcode=%s)，刷新后重试", errcode)
                self.get_access_token(force_refresh=True)
                continue
            logger.error("[WeWork] 接口调用失败 | url=%s | resp=%s", url, data)
            raise WeworkError(errcode, data.get("errmsg", ""))
        raise WeworkError(-1, "unreachable")

    # ------------------------------------------------------------------
    # 媒体文件上传（image/voice/video/file 需要 media_id）
    # ------------------------------------------------------------------
    def upload_media(self, file_path: str, media_type: str = "file") -> str:
        """
        上传临时素材，返回 media_id（有效期 3 天）
        :param file_path: 本地文件路径
        :param media_type: image(10MB) / voice(2MB, AMR) / video(10MB, MP4) / file(20MB)
        """
        if media_type not in ("image", "voice", "video", "file"):
            raise WeworkError(-1, f"不支持的素材类型: {media_type}")
        token = self.get_access_token()
        with open(file_path, "rb") as f:
            resp = requests.post(
                URL_MEDIA_UPLOAD,
                params={"access_token": token, "type": media_type},
                files={"media": f},
                timeout=60,
            )
        resp.raise_for_status()
        data = resp.json()
        if data.get("errcode") not in (0, None):
            raise WeworkError(data["errcode"], data.get("errmsg", ""))
        logger.info("[WeWork] 上传素材成功 | type=%s | media_id=%s", media_type, data["media_id"])
        return data["media_id"]

    def upload_img(self, file_path: str) -> str:
        """
        上传图片获取图片 URL（仅用于图文消息正文中的图片，返回 https 链接）
        :param file_path: 本地图片路径（jpg/png，不超过 10MB）
        """
        token = self.get_access_token()
        with open(file_path, "rb") as f:
            resp = requests.post(
                URL_MEDIA_UPLOAD_IMG,
                params={"access_token": token},
                files={"media": f},
                timeout=60,
            )
        resp.raise_for_status()
        data = resp.json()
        if data.get("errcode") not in (0, None):
            raise WeworkError(data["errcode"], data.get("errmsg", ""))
        return data["url"]


# ----------------------------------------------------------------------
# 全局单例（与 settings.py / config.py 风格保持一致）
# ----------------------------------------------------------------------
_wework_client: Optional[WeworkClient] = None


def get_wework_client() -> WeworkClient:
    """获取全局 WeworkClient 单例（配置读环境变量）"""
    global _wework_client
    if _wework_client is None:
        _wework_client = WeworkClient()
    return _wework_client


if __name__ == "__main__":
    # 简单自测：python wework_client.py
    logging.basicConfig(level=logging.INFO)
    client = get_wework_client()
    if not client.configured:
        print("请先配置 WEWORK_CORP_ID / WEWORK_CORP_SECRET")
    else:
        client.send("text", agent_id=1000081, touser="liuchang", content="来自 wework_client 的测试消息")
