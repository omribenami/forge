"""`forge`: run the Forge server (`python -m forge` works too)."""
from __future__ import annotations

import argparse
import logging
import os


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="forge", description="Forge fabrication server")
    parser.add_argument("--config", "-c", help="forge.yaml to use (default: $FORGE_CONFIG, else ./forge.yaml)")
    parser.add_argument("--host", help="listen address (default: the config's host)")
    parser.add_argument("--port", type=int, help="listen port (default: the config's port, 8484)")
    parser.add_argument("--log-level", default=os.environ.get("FORGE_LOG_LEVEL", "info"),
                        choices=["debug", "info", "warning", "error"])
    args = parser.parse_args(argv)
    logging.basicConfig(level=args.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    import uvicorn

    from .app import create_app, load_config

    config = load_config(args.config)
    if args.host:
        config.host = args.host
    if args.port:
        config.port = args.port
    uvicorn.run(create_app(config), host=config.host, port=config.port, log_level=args.log_level)


if __name__ == "__main__":
    main()
