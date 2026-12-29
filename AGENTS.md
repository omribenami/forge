# Repository Guidelines

## Project Structure & Module Organization

Forge is a Python 3.11+ package under `src/forge/`. Its modules cover the HTTP/WebSocket server, printer control, model operations, vision, and project storage; browser assets and the HUD source are in `web/`, with production output in `src/forge/static/`. Tests live in `tests/` and use small printer/model fixtures in `tests/fixtures/`. Deployment files and container setup are in `deploy/`; slicer profiles are in `profiles/`; architecture and feature notes are in `docs/`; assistant integration code is in `integrations/omarchy/`.

## Build, Test, and Development Commands

- `uv venv && uv pip install -e '.[dev]'` creates a local environment and installs Forge with test dependencies.
- `forge --config forge.yaml` runs the server; use the simulator backend for development without a printer.
- `pytest` runs the Python suite. `pytest tests/test_server_api.py` runs one module.
- `cd web && npm install && npm run build` installs HUD dependencies and builds assets into `src/forge/static/`.
- `docker build -f deploy/Dockerfile -t forge:latest .` builds the deployment image.

## Coding Style & Naming Conventions

Follow the existing Python style: four-space indentation, `snake_case` for modules/functions/variables, and descriptive `Test...` classes or `test_...` functions. Keep API behavior aligned with the contract in `docs/ARCHITECTURE.md`. In the HUD, use TypeScript and follow existing module conventions; component and utility filenames generally use lowercase names. Avoid committing generated dependency directories or unrelated build output.

## Testing Guidelines

Pytest is configured in `pyproject.toml` with `tests/` as its test path and automatic asyncio support. Name tests `test_*.py`; group related behavior by subsystem, as in `test_printer_jobs.py` or `test_vision_watchdog.py`. Add or update focused tests for behavior changes and run the relevant module, then `pytest` when practical. The HUD has project scripts under `web/`; use them when changing browser behavior.

## Commit & Pull Request Guidelines

Recent commits use short, imperative, subsystem-prefixed subjects, for example `Vision: ...`, `Bridge: ...`, and `Print projects: ...`. Keep changes focused and describe the affected area and user-visible effect. Pull requests should summarize behavior changes, note configuration or deployment impacts, link relevant issues when available, and include screenshots for visible HUD changes. Report the checks run and any hardware-dependent behavior that was not exercised.

## Security & Configuration

Use `forge.example.yaml` as the configuration reference. Keep credentials in secret files referenced by `*_file` settings; do not commit secrets, personal printer data, or local configuration. Be careful when changing printer control paths because they can start or stop physical jobs.
