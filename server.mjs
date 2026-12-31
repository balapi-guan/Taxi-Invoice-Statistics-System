import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const root = fileURLToPath(new URL(".", import.meta.url));
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".bcmap": "application/octet-stream",
  ".wasm": "application/wasm",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
};

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    const requestedPath = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    const filePath = normalize(join(root, requestedPath));
    if (!filePath.startsWith(root)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("Not a file");
    const body = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": mimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
});

let port = 8787;
server.on("error", (error) => {
  if (error.code === "EADDRINUSE" && port < 8797) {
    port += 1;
    server.listen(port, "127.0.0.1");
  } else {
    console.error(error);
    process.exitCode = 1;
  }
});

server.on("listening", () => {
  const url = `http://127.0.0.1:${port}`;
  console.log(`\n打车行程总结已启动：${url}`);
  console.log("关闭此窗口即可停止。\n");
  execFile("cmd.exe", ["/c", "start", "", url], { windowsHide: true }, (error) => {
    if (error) {
      console.log(`浏览器未能自动打开，请手动访问：${url}`);
    }
  });
});

server.listen(port, "127.0.0.1");
