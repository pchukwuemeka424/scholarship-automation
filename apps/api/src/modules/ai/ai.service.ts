import { Global, Injectable, Logger, Module, ServiceUnavailableException } from '@nestjs/common';
import OpenAI from 'openai';
import { z, ZodType } from 'zod';
import { env } from '../../config/env';
import { UNTRUSTED_CONTENT_POLICY } from '../../common/untrusted';

export class AiNotConfiguredError extends ServiceUnavailableException {
  constructor() {
    super({
      code: 'AI_NOT_CONFIGURED',
      message: 'The AI provider is not configured. Set OPENROUTER_API_KEY or OPENAI_API_KEY to enable AI-assisted features.',
    });
  }
}

type JsonSchema = Record<string, unknown>;

/** Convert a JSON schema to OpenAI strict-mode form: every object closed, every property required. */
export function toStrictSchema(schema: JsonSchema): JsonSchema {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    const n = { ...(node as JsonSchema) };
    delete n.$schema;
    delete n.format;
    delete n.pattern;
    delete n.minLength;
    delete n.maxLength;
    delete n.default;
    if (n.type === 'object' || n.properties) {
      const props = (n.properties ?? {}) as Record<string, unknown>;
      n.properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, visit(v)]));
      n.required = Object.keys(props);
      n.additionalProperties = false;
    }
    for (const key of ['items', 'anyOf', 'oneOf', 'allOf', '$defs', 'definitions']) {
      if (n[key]) {
        n[key] =
          key === '$defs' || key === 'definitions'
            ? Object.fromEntries(Object.entries(n[key] as Record<string, unknown>).map(([k, v]) => [k, visit(v)]))
            : visit(n[key]);
      }
    }
    return n;
  };
  return visit(schema) as JsonSchema;
}

export interface StructuredRequest<T extends ZodType> {
  name: string;
  schema: T;
  system: string;
  user: string;
  temperature?: number;
  maxTokens?: number;
}

@Injectable()
export class AiService {
  private readonly logger = new Logger('AI');
  private client?: OpenAI;

  private useOpenRouter(): boolean {
    return Boolean(env().OPENROUTER_API_KEY);
  }

  isConfigured(): boolean {
    return Boolean(env().OPENROUTER_API_KEY || env().OPENAI_API_KEY);
  }

  private openai(): OpenAI {
    if (!this.isConfigured()) throw new AiNotConfiguredError();
    if (!this.client) {
      this.client = this.useOpenRouter()
        ? new OpenAI({
            apiKey: env().OPENROUTER_API_KEY,
            baseURL: env().OPENROUTER_BASE_URL,
            defaultHeaders: { 'HTTP-Referer': env().APP_ORIGIN, 'X-Title': 'ScholarPilot AI' },
            maxRetries: 3,
            timeout: 120_000,
          })
        : new OpenAI({ apiKey: env().OPENAI_API_KEY, maxRetries: 3, timeout: 120_000 });
    }
    return this.client;
  }

  /** Structured Outputs call. The response is re-validated against the Zod schema. */
  async structured<T extends ZodType>(req: StructuredRequest<T>): Promise<z.infer<T>> {
    const jsonSchema = toStrictSchema(z.toJSONSchema(req.schema, { target: 'draft-7', unrepresentable: 'any' }) as JsonSchema);
    const started = Date.now();
    const isOr = this.useOpenRouter();
    const completion = await this.openai().chat.completions.create({
      model: isOr ? env().OPENROUTER_MODEL : env().OPENAI_MODEL,
      temperature: req.temperature ?? 0,
      ...(isOr ? { max_tokens: req.maxTokens ?? 8000 } : { max_completion_tokens: req.maxTokens ?? 8000, store: false }),
      messages: [
        { role: 'system', content: `${req.system}\n\n${UNTRUSTED_CONTENT_POLICY}` },
        { role: 'user', content: req.user },
      ],
      response_format: { type: 'json_schema', json_schema: { name: req.name, schema: jsonSchema, strict: true } },
    });
    const choice = completion.choices[0];
    if (choice?.message?.refusal) throw new Error(`AI refused the request: ${choice.message.refusal}`);
    const content = choice?.message?.content;
    if (!content) throw new Error('AI returned an empty response');
    const parsed = req.schema.safeParse(JSON.parse(content));
    if (!parsed.success) {
      throw new Error(`AI output failed validation: ${parsed.error.issues.slice(0, 5).map((i) => i.path.join('.') + ' ' + i.message).join('; ')}`);
    }
    this.logger.log(`structured:${req.name} (${isOr ? 'openrouter' : 'openai'}) ${Date.now() - started}ms tokens=${completion.usage?.total_tokens ?? '?'}`);
    return parsed.data;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const res = await this.openai().embeddings.create({
      model: this.useOpenRouter() ? env().OPENROUTER_EMBEDDING_MODEL : env().OPENAI_EMBEDDING_MODEL,
      input: texts.map((t) => t.slice(0, 8000)),
    });
    return res.data.map((d) => d.embedding);
  }
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

@Global()
@Module({ providers: [AiService], exports: [AiService] })
export class AiModule {}
