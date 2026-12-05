#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import * as z from 'zod/v4';
import { loadConfig } from './config.js';
import { UserError } from './paths.js';
import { FtpWorkspace, LIST_LIMIT } from './workspace.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const relativeInput = z.string().max(4096);

function result(value) { return { content: [{ type: 'text', text: JSON.stringify(value) }] }; }

// Error codes such as 550 or ECONNREFUSED help the caller without exposing
// server text, which may echo paths or account details.
export function failureMessage(error) {
  const code = typeof error?.code === 'number' || /^[A-Z][A-Z0-9_]{1,31}$/u.test(error?.code ?? '') ? ` (${error.code})` : '';
  return `Remote operation failed${code}. Check connectivity and server settings.`;
}

export function redact(text, secrets) {
  return secrets.filter(Boolean).reduce((value, secret) => value.split(secret).join('[redacted]'), String(text));
}

function tool(name, workspace, fn) {
  return async args => {
    try { return result(await fn(args)); }
    catch (error) {
      if (error instanceof UserError) return { content: [{ type: 'text', text: error.message }], isError: true };
      // stderr is the MCP client's log, not the conversation.
      const { password, sftpPassphrase } = workspace.config ?? {};
      console.error(`[ftp-workspace-mcp] ${name}: ${redact(error?.message ?? error, [password, sftpPassphrase])}`);
      return { content: [{ type: 'text', text: failureMessage(error) }], isError: true };
    }
  };
}

export function createServer(workspace) {
  const server = new McpServer({ name: 'ftp-workspace-mcp', version }, {
    instructions: 'Use relative paths beneath the configured roots. List or download only needed files. Call remote_preview_upload before remote_upload. There are no delete or recursive sync tools.'
  });
  server.registerTool('remote_list', {
    description: `List up to ${LIST_LIMIT} allowed entries in one remote directory, sorted by name. Use an empty path for the configured root. If truncated is true, pass nextCursor as cursor with the same path.`,
    inputSchema: z.object({ path: relativeInput.default(''), cursor: relativeInput.optional() }),
    annotations: { readOnlyHint: true }
  }, tool('remote_list', workspace, ({ path, cursor }) => workspace.list(path, cursor)));
  server.registerTool('remote_download', {
    description: 'Download one remote file into the configured local root. Existing differing files require their current SHA-256 as expectedLocalSha256.',
    inputSchema: z.object({ path: relativeInput, expectedLocalSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
    annotations: { readOnlyHint: false }
  }, tool('remote_download', workspace, ({ path, expectedLocalSha256 }) => workspace.download(path, expectedLocalSha256)));
  server.registerTool('remote_preview_upload', {
    description: 'Compare one local file with its remote counterpart and issue a short-lived token if upload is needed. createDirectories lists the missing remote parent directories the upload would create.',
    inputSchema: z.object({ path: relativeInput }),
    annotations: { readOnlyHint: true }
  }, tool('remote_preview_upload', workspace, ({ path }) => workspace.previewUpload(path)));
  server.registerTool('remote_upload', {
    description: 'Upload exactly one file after preview, first creating the remote directories the preview listed. Reject changed local or remote content and verify uploaded bytes. Replacement may not be atomic.',
    inputSchema: z.object({ path: relativeInput, uploadToken: z.string().uuid() }),
    annotations: { readOnlyHint: false, destructiveHint: true }
  }, tool('remote_upload', workspace, ({ path, uploadToken }) => workspace.upload(path, uploadToken)));
  return server;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync.native(import.meta.filename) === realpathSync.native(process.argv[1])) {
  try {
    const config = loadConfig();
    for (const warning of config.warnings) console.error(`[ftp-workspace-mcp] Warning: ${warning}`);
    const workspace = new FtpWorkspace(config);
    // The client closes stdin to end the session. Close the idle remote
    // connection then, or its socket would keep the process running.
    for (const event of ['end', 'close']) process.stdin.once(event, () => { workspace.close(); });
    await serveStdio(() => createServer(workspace));
  } catch (error) {
    console.error(error instanceof UserError ? error.message : 'Failed to start remote MCP server.');
    process.exitCode = 1;
  }
}
