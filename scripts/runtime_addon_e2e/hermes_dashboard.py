"""Types into Hermes's web dashboard chat inside its container, the way the browser does.

The dashboard's chat tab is `/api/pty`: a terminal running `hermes --tui`, whose turns the running
gateway takes. Run by `dashboard_chat` of hermes.sh as `python3 - FAKE_ORIGIN STEP...` with the
image's own interpreter. A step is a message, a slash command, `sleep:SECONDS`, or `key:K` (one
key press, to answer a question the chat asks). What happened is read from the fakes' request log,
not from the terminal.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
import urllib.request

from websockets.asyncio.client import connect

# The token `hermes_dashboard_start` gives the dashboard: obviously fake, loopback only.
URL = "ws://127.0.0.1:9119/api/pty?token=addon-e2e-dashboard-token"
LIMIT = 90
# A turn is over when the fakes have seen nothing new for this long.
SETTLED = 4.0


def seen(fake: str) -> list[dict]:
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with direct.open(f"{fake}/log", timeout=10) as response:
        return json.load(response)["entries"]


async def main(fake: str, steps: list[str]) -> None:
    async with connect(URL, max_size=None) as terminal:
        drawn = bytearray()

        async def read() -> None:
            async for message in terminal:
                drawn.extend(message.encode() if isinstance(message, str) else message)

        async def opened() -> None:
            """Until the composer is drawn, and a little more: the status bar never stops."""
            end = time.monotonic() + LIMIT
            while time.monotonic() < end:
                if "\u276f".encode() in drawn:
                    await asyncio.sleep(SETTLED * 2)
                    return
                await asyncio.sleep(0.5)
            sys.exit(f"dashboard chat: no composer in {LIMIT}s")

        async def answered(mark: int, message: str) -> None:
            """Until the model was asked about `message` and nothing more has followed."""
            end = time.monotonic() + LIMIT
            last, since = -1, time.monotonic()
            while time.monotonic() < end:
                entries = (await asyncio.to_thread(seen, fake))[mark:]
                asked = any(
                    e["service"] == "model" and e["tools"] and message in e["user"] for e in entries
                )
                if len(entries) != last:
                    last, since = len(entries), time.monotonic()
                elif asked and time.monotonic() - since >= SETTLED:
                    return
                await asyncio.sleep(0.5)
            sys.exit(f"dashboard chat: the model was not asked about the step in {LIMIT}s")

        async def type_in(text: str) -> None:
            await terminal.send(text)
            # Sent with the text, the return would be part of a paste.
            await asyncio.sleep(1)
            await terminal.send("\r")

        reader = asyncio.create_task(read())
        await terminal.send("\x1b[RESIZE:200;50]")
        await opened()
        for step in steps:
            mark = len(await asyncio.to_thread(seen, fake))
            if step.startswith("sleep:"):
                await asyncio.sleep(float(step[6:]))
            elif step.startswith("key:"):
                await terminal.send(step[4:])
                await asyncio.sleep(8)
            elif step.startswith("/"):
                await type_in(step)
                await asyncio.sleep(8)
            else:
                await type_in(step)
                await answered(mark, step)
        reader.cancel()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], sys.argv[2:]))
