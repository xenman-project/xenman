#!/usr/bin/env node
// A stand-in for GitHub's release API and download servers, over HTTPS with a
// certificate of its own, plus an HTTP CONNECT proxy in front of it.
//
//   node fake-github.js <dir> <https-port> <proxy-port>
//
// <dir>/cert.pem, key.pem      the certificate
// <dir>/releases.json          what GET /repos/test/releases answers (read on each request)
// <dir>/assets/<name>          the files; /dl/<name> redirects to /assets/<name>
// <dir>/evil                   if present, /dl/ redirects to "localhost" instead
// <dir>/tools.json             what GET /tools answers, as it is: the VM Tools version
// <dir>/tools-evil             if present, /tools redirects to another host instead
// <dir>/requests.log, proxy.log  what was asked

"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const net = require("net");

const [dir, port, proxyPort] = process.argv.slice(2);
const log = (file, line) => fs.appendFileSync(path.join(dir, file), line + "\n");

const server = https.createServer(
  { cert: fs.readFileSync(path.join(dir, "cert.pem")), key: fs.readFileSync(path.join(dir, "key.pem")) },
  (req, res) => {
    const url = new URL(req.url, `https://127.0.0.1:${port}`);
    log("requests.log", `${req.method} ${url.pathname} ua=${req.headers["user-agent"] || ""}`);
    const json = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const releases = () => JSON.parse(fs.readFileSync(path.join(dir, "releases.json"), "utf-8"));

    if (url.pathname === "/repos/test/releases") return json(200, releases());
    if (url.pathname === "/tools") {
      if (fs.existsSync(path.join(dir, "tools-evil"))) {
        res.writeHead(302, { Location: `https://127.0.0.1:${port}/tools-elsewhere` });
        return res.end();
      }
      if (!fs.existsSync(path.join(dir, "tools.json"))) return json(404, {});
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(fs.readFileSync(path.join(dir, "tools.json")));
    }
    let m = /^\/repos\/test\/releases\/tags\/(.+)$/.exec(url.pathname);
    if (m) {
      const r = releases().find((x) => x.tag_name === decodeURIComponent(m[1]));
      return r ? json(200, r) : json(404, { message: "Not Found" });
    }
    m = /^\/dl\/([\w.-]+)$/.exec(url.pathname);
    if (m) {
      const host = fs.existsSync(path.join(dir, "evil")) ? "localhost" : "127.0.0.1";
      res.writeHead(302, { Location: `https://${host}:${port}/assets/${m[1]}` });
      return res.end();
    }
    m = /^\/assets\/([\w.-]+)$/.exec(url.pathname);
    if (m && fs.existsSync(path.join(dir, "assets", m[1]))) {
      const file = path.join(dir, "assets", m[1]);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": fs.statSync(file).size });
      return fs.createReadStream(file).pipe(res);
    }
    json(404, { message: "Not Found" });
  },
);
server.listen(Number(port), "127.0.0.1");

const proxy = http.createServer((req, res) => {
  res.writeHead(405);
  res.end();
});
proxy.on("connect", (req, socket, head) => {
  log("proxy.log", `CONNECT ${req.url} auth=${req.headers["proxy-authorization"] || "-"}`);
  const [host, p] = req.url.split(":");
  const upstream = net.connect(Number(p), host, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
proxy.listen(Number(proxyPort), "127.0.0.1");
