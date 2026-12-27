import asyncio

LISTEN = ("0.0.0.0", 15123)
TARGET = ("127.0.0.1", 5123)
REWRITE_HOST = b"127.0.0.1:5123"


async def pipe_plain(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass


async def pipe_request(reader, writer):
    try:
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = await reader.read(65536)
            if not chunk:
                break
            buf += chunk
        head, sep, rest = buf.partition(b"\r\n\r\n")
        if sep:
            lines = head.split(b"\r\n")
            out = [lines[0]] if lines else []
            for line in lines[1:]:
                if line.lower().startswith(b"host:"):
                    out.append(b"Host: " + REWRITE_HOST)
                else:
                    out.append(line)
            writer.write(b"\r\n".join(out) + b"\r\n\r\n" + rest)
        elif buf:
            writer.write(buf)
        await writer.drain()
        await pipe_plain(reader, writer)
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(client_reader, client_writer):
    try:
        target_reader, target_writer = await asyncio.open_connection(*TARGET)
    except Exception:
        client_writer.close()
        return
    await asyncio.gather(pipe_request(client_reader, target_writer), pipe_plain(target_reader, client_writer))
    try:
        target_writer.close()
    except Exception:
        pass


async def main():
    server = await asyncio.start_server(handle, *LISTEN)
    print("relay listening on 0.0.0.0:15123 -> 127.0.0.1:5123 (rewrites Host)", flush=True)
    async with server:
        await server.serve_forever()


asyncio.run(main())
