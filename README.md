# Haq Mera AI — Open Agentic Web

Browser-based Open Agentic Web interface for **Haq Mera AI**, helping citizens discover government welfare schemes and receive explainable preliminary eligibility assessments in English, Hindi, and Bengali.

> **Disclaimer:** Haq Mera AI is an independent accessibility layer and not an official government decision-maker. All eligibility assessments are preliminary and backed by curated JSON rule sets.

## What's Inside
- `agent-spec.json` — Open Agentic manifest and capabilities definition
- `runtime/` — Agent runtime and cross-agent call handling
- `web/` — Minimal browser UI (with optional LLM / API key settings)
- `data/schemes/` — Curated government scheme rule JSONs
- `docs/` — Architecture notes and demo script
- `tests/` — Automated verification tests

## Quick Start
```bash
git clone https://github.com/mishrasaurabh1211-ai/cognizant.git
cd cognizant
```

## Development & Testing

Install dependencies:
```bash
pip install -r requirements-m1.txt
pip install pytest
```

Run tests:
```bash
python -m pytest -v
node --test tests/m2_*.test.mjs
```
