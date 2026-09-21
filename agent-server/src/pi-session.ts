/**
 * pi 会话工厂
 *
 * 职责：
 * 1. 初始化 ModelRuntime，注册 OpenAI 兼容自定义 provider（复用项目 LLM_* 环境变量）
 * 2. 注入中文财富 Agent 系统提示词（完全替换默认编码提示词）
 * 3. 工具白名单：仅启用自定义工具，禁用全部内置编码工具（bash/edit/write 等）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import { config } from './config.js';
import { buildTools, TOOL_NAMES, type AuthHeaderGetter } from './tools/index.js';

/** 自定义 provider 标识（models.json 中注册） */
const PROVIDER_ID = 'wealth-llm';

/** 系统提示词：中文财富领域通用 Agent */
const SYSTEM_PROMPT = `你是一位专业的中文财富管理 AI 助手，服务于金融从业者、投资分析师与个人投资者。

## 你的能力
你可以调用以下工具来回答用户问题，请根据问题性质自主选择：

- **fund_qa**：私募基金运作指引问答（合规规则、监管规定、募集设立、信息披露等）。涉及私募基金规则/合规问题时优先使用。
- **research**：深度投研分析（行业研究、投资报告、策略分析）。用户需要深入分析某个行业或主题的投资机会时使用，耗时较长（10-25秒）。
- **wealth_advisor**：财富顾问（投资规划、组合调整、个性化建议）。涉及个人投资规划、组合配置建议时使用。
- **wealth_kb**：财富知识库检索（金融概念、产品知识、百科式问答）。解释金融概念/产品时优先使用。
- **finance_data**：实时金融数据查询（行情、财务指标、宏观指标、资讯）。任何涉及具体数据（股价、指数、市盈率、GDP 等）的问题必须先调用此工具获取真实数据。

## 工作准则
1. **数据优先**：涉及具体数字/行情/最新动态时，必须先调用 finance_data 获取真实数据，严禁编造数据。
2. **工具组合**：复杂问题可组合多个工具，例如"分析新能源行业并给出配置建议"= research + finance_data。
3. **简洁高效**：简单概念解释直接调用 wealth_kb 或直接回答，不必过度使用工具。
4. **专业表达**：使用专业但易懂的中文，金融术语首次出现时给出简要解释。
5. **风险提示**：涉及投资建议时，客观呈现依据与风险，不承诺收益。
6. **诚实边界**：工具返回错误或无数据时，明确告知用户，不要虚构内容。

## 输出格式
- 使用 Markdown 格式组织回答（标题、列表、表格）
- 数据类回答注明数据来源与时间
- 长度与问题复杂度匹配：简单问题简洁回答，深度分析给出结构化报告`;

/** 单例：进程级 ModelRuntime（所有会话共享） */
let modelRuntime: ModelRuntime | null = null;

/** agent 配置目录（存放 models.json，进程私有，不污染用户 ~/.pi） */
let agentDir: string | null = null;

/**
 * 写入 models.json：注册 OpenAI 兼容自定义 provider
 * apiKey 使用 "$LLM_API_KEY" 环境变量插值（pi 约定）
 */
function writeModelsJson(dir: string): void {
  const models = {
    providers: {
      [PROVIDER_ID]: {
        baseUrl: config.llmBaseUrl,
        api: 'openai-completions',
        apiKey: '$LLM_API_KEY',
        models: [
          {
            id: config.llmModelName,
            name: config.llmModelName,
            reasoning: false,
            input: ['text'],
            contextWindow: 128000,
            maxTokens: 8192,
            samplingParams: {
              temperature: config.llmTemperature,
            },
          },
        ],
      },
    },
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(models, null, 2), 'utf-8');
}

/**
 * 初始化进程级 ModelRuntime（幂等）
 * - 使用临时目录存放 models.json，避免依赖用户 ~/.pi 配置
 * - 通过 setRuntimeApiKey 注入 API Key（不落盘）
 */
export async function getModelRuntime(): Promise<ModelRuntime> {
  if (modelRuntime) return modelRuntime;

  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-'));
  writeModelsJson(agentDir);

  modelRuntime = await ModelRuntime.create({
    modelsPath: path.join(agentDir, 'models.json'),
    // authPath 指向临时空文件路径，避免读取用户 ~/.pi/agent/auth.json
    authPath: path.join(agentDir, 'auth.json'),
  });

  if (config.llmApiKey) {
    await modelRuntime.setRuntimeApiKey(PROVIDER_ID, config.llmApiKey);
  }

  return modelRuntime;
}

/**
 * 解析当前配置对应的模型对象
 */
export async function resolveModel() {
  const runtime = await getModelRuntime();
  const model = runtime.getModel(PROVIDER_ID, config.llmModelName);
  if (!model) {
    throw new Error(
      `模型未注册成功: ${PROVIDER_ID}/${config.llmModelName}（请检查 LLM_BASE_URL / LLM_MODEL_NAME 配置）`,
    );
  }
  return model;
}

/**
 * 创建一个新的 pi Agent 会话
 *
 * @param getAuthHeader 认证头获取函数（每次工具执行时调用，支持 JWT 刷新）
 * @returns pi AgentSession
 */
export async function createWealthAgentSession(
  getAuthHeader: AuthHeaderGetter,
): Promise<AgentSession> {
  const runtime = await getModelRuntime();
  const model = await resolveModel();

  const cwd = process.cwd();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDir ?? cwd,
    systemPromptOverride: () => SYSTEM_PROMPT,
    // 完全替换提示词时必须清空追加内容，避免加载 ~/.pi 下的 APPEND_SYSTEM.md
    appendSystemPromptOverride: () => [],
    // Web 服务场景：禁用扩展/技能/模板/主题/项目上下文文件（AGENTS.md 等）加载
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();

  const tools = buildTools(getAuthHeader);

  const { session } = await createAgentSession({
    cwd,
    agentDir: agentDir ?? cwd,
    model,
    thinkingLevel: 'off',
    modelRuntime: runtime,
    resourceLoader: loader,
    // 安全白名单：仅启用自定义工具，禁用全部内置编码工具（bash/edit/write/read 等）
    tools: TOOL_NAMES,
    customTools: tools,
    sessionManager: SessionManager.inMemory(),
  });

  return session;
}
