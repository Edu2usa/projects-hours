'use strict';
// Vercel serverless function: every path is rewritten here (see vercel.json). It has no database access at all.
const { ProxyError, proxyRequest, readBody } = require('../prometheus/proxy/core.js');

function sendJson(res, status, message) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify({ ok: false, error: message }));
}

module.exports = async function handler(req, res) {
  try {
    const method = String(req.method || 'GET').toUpperCase();
    const declared = req.headers['content-length'];
    const body = method === 'POST' ? await readBody(req) : undefined;
    const out = await proxyRequest({ method, url: req.url, headers: req.headers, body, contentLength: declared === undefined ? undefined : Number(declared) }, process.env);
    res.statusCode = out.status;
    for (const [name, value] of out.headers) res.setHeader(name, value);
    if (out.setCookies.length) res.setHeader('set-cookie', out.setCookies);
    res.setHeader('content-length', String(out.body.length));
    res.end(out.body);
  } catch (error) {
    if (error instanceof ProxyError) return sendJson(res, error.status, error.status === 404 ? 'Not found' : error.message);
    return sendJson(res, 500, 'Something went wrong.');
  }
};
module.exports.config = { api: { bodyParser: false } };
