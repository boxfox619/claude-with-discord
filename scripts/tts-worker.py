"""늘 떠 있는 소리 합성기. 토막마다 파이썬을 새로 띄우는 시간(0.3~0.5초)을 없앤다.

표준 입력으로 한 줄에 {"id", "text", "voice", "timeout"(초)} 를 받고, 되는 대로 {"id", "audio": base64} 나 {"id", "error"} 를 한 줄씩 낸다.
edge-tts 가 깔린 파이썬으로 띄운다 (src/utils/ttsWorker.ts).
"""
import asyncio
import base64
import json
import sys

import edge_tts


async def synthesize(job):
    audio = bytearray()
    async for chunk in edge_tts.Communicate(job["text"], job["voice"]).stream():
        if chunk["type"] == "audio":
            audio += chunk["data"]
    return bytes(audio)


async def speak(job):
    try:
        audio = await asyncio.wait_for(synthesize(job), job["timeout"])
        answer = {"id": job["id"], "audio": base64.b64encode(audio).decode()}
    except Exception as err:  # 한 토막이 실패해도 다음 토막은 만들어야 한다
        answer = {"id": job["id"], "error": f"{type(err).__name__}: {err}"[:300]}
    sys.stdout.write(json.dumps(answer) + "\n")
    sys.stdout.flush()


async def main():
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=1 << 20)
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    running = set()
    while line := await reader.readline():
        task = asyncio.create_task(speak(json.loads(line)))
        running.add(task)
        task.add_done_callback(running.discard)


asyncio.run(main())
