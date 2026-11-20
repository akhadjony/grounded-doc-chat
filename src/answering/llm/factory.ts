import type { Config } from '../../config.js';
import { AnthropicChatModel } from './anthropic.js';
import type { ChatModel } from './chat-model.js';
import { FakeChatModel } from './fake.js';
import { OpenAiCompatibleChatModel } from './openai-compatible.js';

export function createChatModel(config: Config): ChatModel {
  switch (config.llm.provider) {
    case 'anthropic':
      return new AnthropicChatModel({
        model: config.llm.anthropic.model,
        effort: config.llm.anthropic.effort,
        fallbacks: config.llm.anthropic.fallbacks,
        maxTokens: config.answers.maxTokens,
      });
    case 'openai':
      return new OpenAiCompatibleChatModel({
        baseUrl: config.llm.openai.baseUrl,
        apiKey: config.llm.openai.apiKey,
        model: config.llm.openai.model,
        maxTokens: config.answers.maxTokens,
        reasoningEffort: config.llm.openai.reasoningEffort,
      });
    case 'fake':
      return new FakeChatModel({ tokenDelayMs: config.env === 'test' ? 0 : 15 });
  }
}
