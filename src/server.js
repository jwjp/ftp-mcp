#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { existsSync, realpathSync } from 'node:fs';
import * as z from 'zod/v4';
import { loadConfig } from './config.js';
import { UserError } from './paths.js';
import { FtpWorkspace } from './workspace.js';

function result(value) { return { content: [{ type: 'text', text: JSON.stringify(value) }] }; }
function tool(fn) {
  return async args => {
    try { return result(await fn(args)); }
    catch (error) {
      const message = error instanceof UserError ? error.message : 'Remote operation failed. Check connectivity and server settings.';
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  };
}

export function createServer(workspace) {
  const server = new McpServer({ name: 'ftp-workspace-mcp', version: '0.2.1' }, {
    instructions: 'Use relative paths beneath the configured roots. List or download only needed files. Call remote_preview_upload before remote_upload. There are no delete or recursive sync tools.'
  });
  server.registerTool('remote_list', {
    description: 'List up to 200 allowed entries in one remote directory. Use an empty path for the configured root.',
    inputSchema: z.object({ path: z.string().default('') }),
    annotations: { readOnlyHint: true }
  }, tool(({ path }) => workspace.list(path)));
  server.registerTool('remote_download', {
    description: 'Download one remote file into the configured local root. Existing differing files require their current SHA-256 as expectedLocalSha256.',
    inputSchema: z.object({ path: z.string(), expectedLocalSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
    annotations: { readOnlyHint: false }
  }, tool(({ path, expectedLocalSha256 }) => workspace.download(path, expectedLocalSha256)));
  server.registerTool('remote_preview_upload', {
    description: 'Compare one local file with its remote counterpart and issue a short-lived token if upload is needed.',
    inputSchema: z.object({ path: z.string() }),
    annotations: { readOnlyHint: true }
  }, tool(({ path }) => workspace.previewUpload(path)));
  server.registerTool('remote_upload', {
    description: 'Upload exactly one file after preview. Reject changed local or remote content and verify uploaded bytes. Replacement may not be atomic.',
    inputSchema: z.object({ path: z.string(), uploadToken: z.string().uuid() }),
    annotations: { readOnlyHint: false, destructiveHint: true }
  }, tool(({ path, uploadToken }) => workspace.upload(path, uploadToken)));
  return server;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync.native(import.meta.filename) === realpathSync.native(process.argv[1])) {
  try {
    const workspace = new FtpWorkspace(loadConfig());
    await serveStdio(() => createServer(workspace));
  } catch (error) {
    console.error(error instanceof UserError ? error.message : 'Failed to start remote MCP server.');
    process.exitCode = 1;
  }
}
