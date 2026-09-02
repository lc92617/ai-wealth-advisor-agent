"""知识库 API 连通性验证脚本

使用：
    python scripts/verify_kb_client.py
    python scripts/verify_kb_client.py --skip-chat
    python scripts/verify_kb_client.py --kb-id 123456

校验流程：
1. 加载环境变量（KB_BASE_URL / KB_CLIENT_ID / KB_CLIENT_SECRET / KB_USER_NAME）
2. 调用 /api/kb-api/auth/token 验证凭据
3. （可选）调用 kb_list 验证业务联通
"""
from __future__ import annotations

import argparse
import base64
import logging
import sys

from knowledge_base_client import (
    KnowledgeBaseClient,
    KnowledgeBaseError,
    load_kb_config,
)


def main() -> int:
    parser = argparse.ArgumentParser(description="知识库 API 连通性验证")
    parser.add_argument(
        "--kb-id",
        type=int,
        default=37,
        help="校验目标知识库 ID（可选，调 /v1/kb/info 验证）",
    )
    parser.add_argument(
        "--skip-chat",
        action="store_true",
        help="跳过流式问答自检",
    )
    parser.add_argument(
        "--question",
        default="你好，请介绍下恒生投顾交易系统",
        help="验证流式问答时使用的问句",
    )
    parser.add_argument("-v", "--verbose", action="store_true", help="DEBUG 日志")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
    )
    logger = logging.getLogger("verify-kb")

    cfg = load_kb_config()
    if not cfg.enabled:
        logger.error(
            "凭据未配置：请设置 KB_BASE_URL / KB_CLIENT_ID / KB_CLIENT_SECRET"
        )
        return 2

    logger.info("KB base_url = %s", cfg.base_url)
    logger.info("KB user_name = %s", cfg.user_name)

    client = KnowledgeBaseClient(cfg)
    try:
        # 1. 鉴权
        try:
            token = client.get_token()
        except KnowledgeBaseError as e:
            logger.error("获取 token 失败: %s", e)
            return 1
        logger.info(
            "token OK | expires_in=%ss | token_type=%s | access_token=%s",
            token.expires_in,
            token.token_type,
            token.access_token,
        )

        # 2. 业务自检
        if args.kb_id is not None:
            try:
                info = client.kb_info(args.kb_id)
                logger.info("kb_info OK: %s", info.name)
            except KnowledgeBaseError as e:
                logger.warning("kb_info 失败: %s", e)

        try:
            page = client.kb_list(page=1, size=10)
            logger.info(
                "kb_list OK | total=%s, current_page=%s, returned=%d, ki_list=%s",
                page.total,
                page.currentPage,
                len(page.items()),
                page.items()
            )
        except KnowledgeBaseError as e:
            logger.warning("kb_list 失败: %s", e)

        # 3. 流式问答自检
        if not args.skip_chat:
            logger.info("流式问答自检（请确保目标知识库 ID 在白名单内）...")
            try:
                kb_id = int(args.kb_id)
                events = list(client.chat_create_parsed(
                    kb_ids=[kb_id],
                    messages=[{"role": "user", "content": args.question}],
                ))
                if not events:
                    logger.warning("流式问答未返回任何事件")
                    return 0
                answer = "".join(
                    base64.b64decode(e.data).decode("utf-8")
                    if isinstance(e.data, str) and e.data
                    else (e.content or "")
                    for e in events
                )
                logger.info("流式问答 OK | 事件=%d | 答案片段=%s | events=%s", len(events), answer[:80], events)
            except KnowledgeBaseError as e:
                logger.error("流式问答失败: %s", e)
                return 1

        return 0
    finally:
        client.close()


if __name__ == "__main__":
    sys.exit(main())