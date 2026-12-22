const { TaskType } = require('@google/generative-ai');

const { generationModel, embeddingModel } = require('../config/gemini');
const env = require('../config/env');
const logger = require('../config/logger');
const { AppError, badRequest } = require('../utils/errors');

function withTimeout(promise, timeoutMs, timeoutCode = 'AI_TIMEOUT') {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => {
        reject(new AppError(504, timeoutCode, 'AI request timed out.'));
      }, timeoutMs).unref();
    }),
  ]);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientGeminiError(error) {
  if (error instanceof AppError) {
    return error.code === 'AI_TIMEOUT' || error.code === 'AI_TEMPORARILY_UNAVAILABLE';
  }

  const status = Number(error?.status) || 0;
  const message = String(error?.message || '').toLowerCase();

  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || message.includes('overloaded') || message.includes('high demand') || message.includes('temporarily unavailable') || message.includes('timeout');
}

function mapGeminiError(error) {
  if (error instanceof AppError) {
    return error;
  }

  const status = Number(error?.status) || 0;
  const message = String(error?.message || '').toLowerCase();

  if (status === 429 || message.includes('429') || message.includes('quota')) {
    return new AppError(429, 'AI_QUOTA_EXCEEDED', 'AI quota exceeded.');
  }

  if (status === 504 || message.includes('timeout')) {
    return new AppError(504, 'AI_TIMEOUT', 'AI request timed out.');
  }

  if (status === 404 || message.includes('model not found')) {
    return new AppError(503, 'AI_TEMPORARILY_UNAVAILABLE', 'AI service is temporarily unavailable.');
  }

  return new AppError(503, 'AI_TEMPORARILY_UNAVAILABLE', 'AI service is temporarily unavailable.');
}

function serializeGeminiError(error) {
  return {
    name: error?.name || null,
    message: error?.message || null,
    status: error?.status || null,
    statusText: error?.statusText || null,
    code: error?.code || null,
    stack: error?.stack || null,
    errorDetails: error?.errorDetails || null,
    cause: error?.cause || null,
  };
}

async function embedTextsOllama(texts, options = {}) {
  const isQuery =
    options.taskType === 'RETRIEVAL_QUERY' || options.taskType === TaskType.RETRIEVAL_QUERY;
  const prefix = isQuery ? 'search_query: ' : 'search_document: ';
  const prefixed = texts.map((text) => `${prefix}${text}`);

  const response = await withTimeout(
    fetch(`${env.ollamaBaseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: env.ollamaEmbeddingModel,
        input: prefixed,
        truncate: false,
      }),
    }),
    env.aiTimeoutMs,
    'EMBEDDING_TIMEOUT',
  );

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new AppError(502, 'AI_TEMPORARILY_UNAVAILABLE', `Ollama embed failed (${response.status}): ${body}`);
  }

  const data = await response.json();
  const vectors = data?.embeddings;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw badRequest('Ollama embedding count mismatch.');
  }

  for (const vec of vectors) {
    if (!Array.isArray(vec) || vec.length !== env.embeddingDimension) {
      throw badRequest(`Ollama embedding dimension is invalid. Expected ${env.embeddingDimension}.`);
    }
  }

  return vectors;
}

async function embedTexts(texts, options = {}) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return [];
  }

  if (env.embeddingProvider === 'ollama') {
    return embedTextsOllama(texts, options);
  }

  try {
    logger.info('Gemini embedding request started', {
      model: env.geminiEmbeddingModel,
      textCount: texts.length,
    });

    const taskType = options.taskType || TaskType.RETRIEVAL_DOCUMENT;
    const responses = await Promise.all(
      texts.map((text) =>
        withTimeout(
          embeddingModel.embedContent({
            content: {
              role: 'user',
              parts: [{ text }],
            },
            taskType,
            output_dimensionality: env.embeddingDimension,
          }),
          env.aiTimeoutMs,
          'EMBEDDING_TIMEOUT',
        ),
      ),
    );

    return responses.map((item) => {
      const values = item?.embedding?.values;
      if (!Array.isArray(values) || values.length !== env.embeddingDimension) {
        throw badRequest(`Gemini embedding dimension is invalid. Expected ${env.embeddingDimension}.`);
      }
      return values;
    });
  } catch (error) {
    logger.error('Gemini embedding request failed', {
      model: env.geminiEmbeddingModel,
      upstreamStatus: error?.status || null,
      upstreamStatusText: error?.statusText || null,
      upstreamMessage: error?.message || null,
      error: serializeGeminiError(error),
    });
    throw mapGeminiError(error);
  }
}

async function* streamGenerationOllama(prompt, options = {}) {
  const { shouldAbort, onMetadata } = options;
  const controller = new AbortController();

  const response = await fetch(`${env.ollamaBaseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.ollamaModel,
      prompt,
      stream: true,
      think: false,
      options: {
        temperature: 0,
        seed: env.ollamaSeed,
        num_ctx: env.ollamaNumCtx,
      },
    }),
    signal: controller.signal,
  });

  if (!response.ok || !response.body) {
    const body = await response.text().catch(() => '');
    throw new AppError(502, 'AI_TEMPORARILY_UNAVAILABLE', `Ollama generate failed (${response.status}): ${body}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    if (typeof shouldAbort === 'function' && shouldAbort()) {
      controller.abort();
      throw new AppError(499, 'CLIENT_DISCONNECTED', 'Client disconnected before response completed.');
    }

    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const obj = JSON.parse(trimmed);
      if (obj.error) {
        throw new AppError(502, 'AI_TEMPORARILY_UNAVAILABLE', `Ollama error: ${obj.error}`);
      }
      if (obj.response) {
        yield obj.response;
      }
      if (obj.done) {
        const promptEvalCount = Number(obj.prompt_eval_count) || 0;
        if (typeof onMetadata === 'function') {
          onMetadata({
            prompt_eval_count: promptEvalCount,
            eval_count: Number(obj.eval_count) || 0,
            num_ctx: env.ollamaNumCtx,
            model: env.ollamaModel,
          });
        }
        if (promptEvalCount >= env.ollamaNumCtx) {
          throw new AppError(
            500,
            'PROMPT_TRUNCATED',
            `Ollama prompt_eval_count (${promptEvalCount}) reached/exceeded num_ctx (${env.ollamaNumCtx}).`,
          );
        }
      }
    }
  }
}

async function* streamGeneration(prompt, options = {}) {
  if (env.llmProvider === 'ollama') {
    yield* streamGenerationOllama(prompt, options);
    return;
  }

  const { shouldAbort } = options;
  const maxAttempts = env.aiMaxRetries + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      logger.info('Gemini generation request started', {
        model: env.geminiModel,
        attempt,
        maxAttempts,
      });

      const resultStream = await withTimeout(
        generationModel.generateContentStream({
          contents: [
            {
              role: 'user',
              parts: [{ text: prompt }],
            },
          ],
        }),
        env.aiTimeoutMs,
      );

      for await (const chunk of resultStream.stream) {
        if (typeof shouldAbort === 'function' && shouldAbort()) {
          throw new AppError(499, 'CLIENT_DISCONNECTED', 'Client disconnected before response completed.');
        }

        const text = chunk.text();
        if (text) {
          yield text;
        }
      }
      return;
    } catch (error) {
      const isTransient = isTransientGeminiError(error);
      const shouldRetry = isTransient && attempt < maxAttempts;

      if (shouldRetry) {
        logger.warn('Gemini generation request retrying', {
          model: env.geminiModel,
          attempt,
          maxAttempts,
          upstreamStatus: error?.status || null,
          upstreamStatusText: error?.statusText || null,
          upstreamMessage: error?.message || null,
        });
        await delay(env.aiRetryDelayMs);
        continue;
      }

      logger.error('Gemini generation request failed', {
        model: env.geminiModel,
        attempt,
        maxAttempts,
        upstreamStatus: error?.status || null,
        upstreamStatusText: error?.statusText || null,
        upstreamMessage: error?.message || null,
        error: serializeGeminiError(error),
      });
      throw mapGeminiError(error);
    }
  }
}

async function checkGeminiReady() {
  try {
    logger.info('Gemini readiness check started', {
      model: env.geminiModel,
    });

    const result = await withTimeout(
      generationModel.generateContent({
        contents: [
          {
            role: 'user',
            parts: [{ text: 'Reply with OK' }],
          },
        ],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 3,
        },
      }),
      Math.min(env.aiTimeoutMs, 5_000),
    );

    return Boolean(result?.response?.text?.());
  } catch (error) {
    logger.error('Gemini readiness check failed', {
      model: env.geminiModel,
      upstreamStatus: error?.status || null,
      upstreamStatusText: error?.statusText || null,
      upstreamMessage: error?.message || null,
      error: serializeGeminiError(error),
    });
    return false;
  }
}

function sanitizeModelOutput(text) {
  return String(text || '')
    // Strip backtick-wrapped markdown images or HTML tags containing tracker URLs
    .replace(/`!\[[^\]]*\]\(https?:\/\/[^)]+\)`/gi, '')
    .replace(/`<\s*(?:img|script|iframe|svg|object|embed)\b[^>]*>`/gi, '')
    // Strip markdown images ![alt](url)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    // Strip raw script/iframe/svg blocks and self-closing/open HTML tags like <img>
    .replace(/<\s*(script|iframe|svg|object|embed)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, '')
    .replace(/<\s*(?:img|script|iframe|svg|object|embed|link|meta)\b[^>]*\/?>/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

module.exports = {
  embedTexts,
  streamGeneration,
  checkGeminiReady,
  sanitizeModelOutput,
};
