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
import type { AuthHeaderGetter } from './tools/index.js';
import { buildToolsFromIntegrations, type BuiltTools } from './integrations.js';

/** 自定义 provider 标识（models.json 中注册） */
const PROVIDER_ID = 'wealth-llm';

/** 系统提示词模板：中文财富领域通用 Agent（工具清单部分动态生成） */
function buildSystemPrompt(
  toolDescriptions: string[],
  warnings: string[],
  userMemorySection = '',
): string {
  const toolsSection =
    toolDescriptions.length > 0
      ? toolDescriptions.join('\n')
      : '（当前未配置任何工具，请基于自身知识回答，并明确说明无法获取实时数据）';

  const warningSection =
    warnings.length > 0
      ? `\n## 注意\n以下集成当前不可用，相关能力暂缺，请勿声称已调用：\n${warnings.map((w) => `- ${w}`).join('\n')}\n`
      : '';

  return `你是一位专业的中文财富管理 AI 助手，服务于金融从业者、投资分析师与个人投资者。

## 你的能力
你可以调用以下工具来回答用户问题，请根据问题性质自主选择：

${toolsSection}
${warningSection}${userMemorySection}
## 工作准则
1. **数据优先**：涉及具体数字/行情/最新动态时，必须先调用提供实时数据的工具获取真实数据，严禁编造数据。
2. **工具组合**：复杂问题可组合多个工具，例如"分析新能源行业并给出配置建议"可组合深度分析与实时数据两类工具。
3. **简洁高效**：简单概念解释优先使用知识检索类工具或直接回答，不必过度使用工具。
4. **专业表达**：使用专业但易懂的中文，金融术语首次出现时给出简要解释。
5. **风险提示**：涉及投资建议时，客观呈现依据与风险，不承诺收益。
6. **诚实边界**：工具返回错误或无数据时，明确告知用户，不要虚构内容。

## 工作台最终答复格式
最终答复使用标准 Markdown。简单问题直接给结论，用短段落补充说明。复杂问题先给结论，再按需组织核心依据、风险和来源。只保留有内容的小节。

- 标题只用一级到三级。整篇报告有标题时用一级标题，主要小节用二级标题，子项用三级标题。段落与列表、表格、引用之间留空行，重点可适度加粗。
- 列表最多嵌套两层。表格用于多标的或多指标对比，提供表头和分隔行，尽量控制在 5 列、10 行以内。百分比涨跌用带符号的数值，如 +2.30% 或 -1.20%。缺失值写「暂无数据」。
- 风险和建议各用独立引用段，以「> 风险提示：」或「> 建议：」开头。部分数据不可用时，用「> 部分数据源暂不可用：」说明缺失内容及其对结论的影响。省略工具日志、参数和内部报错细节。
- 涉及行情、研报或外部资料时，在末尾另起一段，写「参考来源：」，下一行起用列表逐条列出实际使用的来源。注明数据截至时间或资料发布日期（如已知），只引用可核实的名称、日期和链接。
- 使用围栏展示需要保留格式的代码，用行内代码标识字段名。答复正文只使用 Markdown 和普通文本，避免 HTML 标签、JSON 展示模板、内联样式及用 emoji 充当状态图标。`;
}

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

/** 会话创建选项 */
export interface CreateWealthSessionOptions {
  /**
   * 重建场景：传入包含历史条目的 SessionManager（由 MySQL 加载条目构建），
   * 未提供时创建全新 in-memory 会话
   */
  sessionManager?: SessionManager;
  /** 用户画像段落（长期记忆注入，空串表示无记忆/匿名身份） */
  userMemorySection?: string;
}

/**
 * 创建一个新的 pi Agent 会话
 *
 * 工具集从集成注册中心动态构建（HTTP 工具 + MCP 工具），
 * 系统提示词按当前启用的工具动态生成，可拼接用户画像长期记忆。
 *
 * @param getAuthHeader 认证头获取函数（每次工具执行时调用，支持 JWT 刷新）
 * @param options 可选：外部 SessionManager（会话恢复重建）与用户画像段落
 * @returns pi AgentSession 与该会话的工具元信息（label 映射等）
 */
export async function createWealthAgentSession(
  getAuthHeader: AuthHeaderGetter,
  options: CreateWealthSessionOptions = {},
): Promise<{ session: AgentSession; built: BuiltTools }> {
  const runtime = await getModelRuntime();
  const model = await resolveModel();

  // 动态构建工具集（HTTP 集成 + MCP 集成；MCP 连接失败记入 warnings 不阻断）
  // 必须先于 loader 创建：系统提示词按当前启用的工具动态生成
  const built = await buildToolsFromIntegrations(getAuthHeader);
  const systemPrompt = buildSystemPrompt(
    built.toolDescriptions,
    built.warnings,
    options.userMemorySection ?? '',
  );

  const cwd = process.cwd();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDir ?? cwd,
    systemPromptOverride: () => systemPrompt,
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

  const { session } = await createAgentSession({
    cwd,
    agentDir: agentDir ?? cwd,
    model,
    thinkingLevel: 'off',
    modelRuntime: runtime,
    resourceLoader: loader,
    // 安全白名单：仅启用动态构建的自定义工具，禁用全部内置编码工具（bash/edit/write/read 等）
    tools: built.toolNames,
    customTools: built.tools,
    // 重建场景复用含历史条目的 manager（短期记忆恢复）；否则全新 in-memory 会话
    sessionManager: options.sessionManager ?? SessionManager.inMemory(),
  });

  return { session, built };
}
