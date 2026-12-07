#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import * as z from 'zod/v4';
import { loadConfig } from './config.js';
import { UserError } from './paths.js';
import { COMPARE_HASH_LIMIT, FtpWorkspace, LIST_LIMIT } from './workspace.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const relativeInput = z.string().max(4096);

// structuredContent lets clients read fields without parsing text; the JSON
// text stays for clients that read only content.
function result(value) { return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }; }

// Output schemas describe every field a tool returns. Optional fields stay
// optional: the SDK turns a result that fails its schema into an error, and a
// completed upload must not be reported as failed.
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const listOutput = z.object({
  entries: z.array(z.object({
    name: z.string(),
    type: z.enum(['directory', 'file']),
    size: z.number().nullable(),
    modifiedAt: z.string().nullable()
  })),
  truncated: z.boolean(),
  nextCursor: z.string().nullable(),
  leftovers: z.array(z.string()).optional()
});
const compareOutput = z.object({
  path: z.string(),
  localExists: z.boolean(),
  remoteExists: z.boolean(),
  entries: z.array(z.object({
    name: z.string(),
    type: z.enum(['directory', 'file', 'mixed']),
    status: z.enum(['localOnly', 'remoteOnly', 'typeDiffers', 'both', 'sizeDiffers', 'sizeUnknown', 'sameSize', 'same', 'differs']),
    localBytes: z.number().nullable(),
    remoteBytes: z.number().nullable()
  })),
  truncated: z.boolean(),
  nextCursor: z.string().nullable(),
  hashLimited: z.boolean().optional()
});
const downloadOutput = z.object({
  path: z.string(),
  status: z.enum(['downloaded', 'unchanged']),
  sha256,
  bytes: z.number(),
  warning: z.string().optional()
});
const previewOutput = z.object({
  path: z.string(),
  changed: z.boolean(),
  localSha256: sha256,
  remoteSha256: sha256.nullable(),
  localBytes: z.number(),
  remoteBytes: z.number().nullable(),
  createDirectories: z.array(z.string()),
  uploadToken: z.string().nullable()
});
const deletePreviewOutput = z.object({
  path: z.string(),
  sha256,
  bytes: z.number(),
  deleteToken: z.string()
});
const deleteOutput = z.object({
  path: z.string(),
  status: z.literal('deleted'),
  sha256,
  bytes: z.number()
});
const uploadOutput = z.object({
  path: z.string(),
  status: z.literal('uploaded'),
  sha256,
  bytes: z.number(),
  createdDirectories: z.array(z.string()).optional(),
  warning: z.string().optional()
});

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
    instructions: 'Use relative paths beneath the configured roots. List or download only needed files; remote_compare shows which files in a directory differ. Call remote_preview_upload before remote_upload. '
      + (workspace.config?.allowDelete
        ? 'Delete a remote file only when the user asked for it: call remote_preview_delete, show the user the path, then call remote_delete. There is no recursive sync or directory deletion.'
        : 'There are no delete or recursive sync tools.')
  });
  server.registerTool('remote_list', {
    description: `List up to ${LIST_LIMIT} allowed entries in one remote directory, sorted by name. Use an empty path for the configured root. If truncated is true, pass nextCursor as cursor with the same path. leftovers, when present, names files an interrupted upload left in this directory, or that an upload running right now is using: .mcp-upload-* is a partial copy, and .mcp-backup-* is the previous version of a file whose replacement did not finish. These tools cannot read or remove them, so tell the user.`,
    inputSchema: z.object({ path: relativeInput.default(''), cursor: relativeInput.optional() }),
    outputSchema: listOutput,
    annotations: { readOnlyHint: true }
  }, tool('remote_list', workspace, ({ path, cursor }) => workspace.list(path, cursor)));
  server.registerTool('remote_compare', {
    description: `Compare one local directory with its remote counterpart, one level deep, sorted by name, up to ${LIST_LIMIT} entries per page. Status is localOnly, remoteOnly, typeDiffers, both (directories), sizeDiffers, sizeUnknown, or sameSize. With hash true, up to ${COMPARE_HASH_LIMIT} same-size files per page are read and marked same or differs; hashLimited says some were not. Changes nothing.`,
    inputSchema: z.object({ path: relativeInput.default(''), cursor: relativeInput.optional(), hash: z.boolean().default(false) }),
    outputSchema: compareOutput,
    annotations: { readOnlyHint: true }
  }, tool('remote_compare', workspace, ({ path, cursor, hash }) => workspace.compare(path, cursor, hash)));
  server.registerTool('remote_download', {
    description: 'Download one remote file into the configured local root. Existing differing files require their current SHA-256 as expectedLocalSha256.',
    inputSchema: z.object({ path: relativeInput, expectedLocalSha256: sha256.optional() }),
    outputSchema: downloadOutput,
    annotations: { readOnlyHint: false }
  }, tool('remote_download', workspace, ({ path, expectedLocalSha256 }) => workspace.download(path, expectedLocalSha256)));
  server.registerTool('remote_preview_upload', {
    description: 'Compare one local file with its remote counterpart and issue a short-lived token if upload is needed. createDirectories lists the missing remote parent directories the upload would create.',
    inputSchema: z.object({ path: relativeInput }),
    outputSchema: previewOutput,
    annotations: { readOnlyHint: true }
  }, tool('remote_preview_upload', workspace, ({ path }) => workspace.previewUpload(path)));
  server.registerTool('remote_upload', {
    description: 'Upload exactly one file after preview, first creating the remote directories the preview listed. Reject changed local or remote content and verify uploaded bytes. Replacement may not be atomic.',
    inputSchema: z.object({ path: relativeInput, uploadToken: z.string().uuid() }),
    outputSchema: uploadOutput,
    annotations: { readOnlyHint: false, destructiveHint: true }
  }, tool('remote_upload', workspace, ({ path, uploadToken }) => workspace.upload(path, uploadToken)));
  // Registered only when REMOTE_ALLOW_DELETE=true, so a client never sees
  // the tools unless the user turned deletion on.
  if (workspace.config?.allowDelete) {
    server.registerTool('remote_preview_delete', {
      description: 'Hash one remote file and issue a short-lived token for deleting exactly that version. Deletes nothing.',
      inputSchema: z.object({ path: relativeInput }),
      outputSchema: deletePreviewOutput,
      annotations: { readOnlyHint: true }
    }, tool('remote_preview_delete', workspace, ({ path }) => workspace.previewDelete(path)));
    server.registerTool('remote_delete', {
      description: 'Delete exactly one remote file after remote_preview_delete, only if its content still matches the preview. Use only when the user asked for the deletion. Directories are never deleted.',
      inputSchema: z.object({ path: relativeInput, deleteToken: z.string().uuid() }),
      outputSchema: deleteOutput,
      annotations: { readOnlyHint: false, destructiveHint: true }
    }, tool('remote_delete', workspace, ({ path, deleteToken }) => workspace.delete(path, deleteToken)));
  }
  return server;
}

// What `ftp-workspace-mcp --check` prints after it connected with the
// configured settings and listed the remote root. It changes nothing.
export async function checkConnection(workspace) {
  const { protocol, host, port, remoteRoot, localRoot } = workspace.config;
  const { entries, truncated } = await workspace.list('');
  return [
    `Connected to ${host}:${port} over ${protocol}.`,
    `Remote root ${remoteRoot}: ${entries.length}${truncated ? ' or more' : ''} ${entries.length === 1 && !truncated ? 'entry' : 'entries'} visible to the tools.`,
    `Local root ${localRoot}.`
  ];
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync.native(import.meta.filename) === realpathSync.native(process.argv[1])) {
  try {
    const config = loadConfig();
    for (const warning of config.warnings) console.error(`[ftp-workspace-mcp] Warning: ${warning}`);
    const workspace = new FtpWorkspace(config);
    if (process.argv.includes('--check')) {
      // A settings test to run in a terminal, without an MCP client.
      try {
        for (const line of await checkConnection(workspace)) console.log(line);
      } catch (error) {
        if (error instanceof UserError) throw error;
        console.error(redact(error?.message ?? error, [config.password, config.sftpPassphrase]));
        throw new UserError(failureMessage(error));
      } finally {
        await workspace.close();
      }
      process.exit(0);
    }
    // The client closes stdin to end the session. Close the idle remote
    // connection then, or its socket would keep the process running.
    for (const event of ['end', 'close']) process.stdin.once(event, () => { workspace.close(); });
    await serveStdio(() => createServer(workspace));
  } catch (error) {
    console.error(error instanceof UserError ? error.message : 'Failed to start remote MCP server.');
    process.exitCode = 1;
  }
}
