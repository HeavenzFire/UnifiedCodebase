# HeavenzFire Multi-Model Consensus

A Windows-local, sequential inference cross-checker for Ollama and the HeavenzFire OpenAI-compatible inference facade.

## Safety and correctness properties
- Models are called sequentially; no parallel model loading.
- Only distinct model families count toward quorum. Runtime aliases do not create independent votes.
- Ollama models are skipped when estimated weight memory plus the configured reserve exceeds currently free physical memory.
- Skipped and failed models are recorded and never counted as votes.
- Consensus is withheld unless at least two independent families agree.
- Each run writes a JSON evidence report and an fsync'd JSONL summary ledger.
- Agreement is not proof of truth; use deterministic tests, source checks, or domain-specific validators for consequential decisions.

## Run

```powershell
node .\cross-verify.cjs "Calculate 19 multiplied by 37. State the result clearly." --expected=703
node --test .\cross-verify.test.cjs
```

Defaults: HeavenzFire facade at `127.0.0.1:11820`, Ollama at `127.0.0.1:11434`, 384 MB free-memory reserve, 768-token context. Override with `HEAVENZFIRE_INFERENCE_URL`, `OLLAMA_HOST`, `HF_CONSENSUS_RESERVE_MB`, and `HF_CONSENSUS_TIMEOUT_MS`.

Model families currently catalogued: Qwen 2, Llama 3.2, Gemma 3. The Llama HeavenzFire runtime aliases share the Llama family and are not counted as separate votes.