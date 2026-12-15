-- OpenRouter accounts (an API key Pi runs OpenRouter's models on, pi_harness feature): only adds a
-- value, so the API before it keeps working.
ALTER TYPE "Harness" ADD VALUE IF NOT EXISTS 'openrouter';
