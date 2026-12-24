import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import type * as acp from '@agentclientprotocol/sdk'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { Server } from '@modelcontextprotocol/server'
import { waitWithin } from '../../runtime/process/timeout.ts'

/** Own only the loopback transport. Accepted tool execution drains independently. */
export async function listenForToolRequests(
  serverName: string,
  scopedInstructions: string,
  capabilities: acp.AgentCapabilities | undefined,
  available: () => boolean,
  register: (server: Server) => void,
) {
  const path = `/${randomBytes(32).toString('hex')}`
  const sessions = new Set<Server>()
  // MCP GET streams can stay open indefinitely. Only admitted POST response
  // tails carry a request result that must drain before transport disposal.
  const responseTails = new Set<Promise<void>>()
  const http = createServer((request, response) => {
    if (
      !available() ||
      request.url !== path ||
      request.headers.origin !== undefined ||
      request.headers.host !== `127.0.0.1:${port}`
    ) {
      response.writeHead(403).end()
      return
    }
    if (request.method === 'POST') {
      let resolve!: () => void
      const tail = new Promise<void>((done) => {
        resolve = done
      })
      responseTails.add(tail)
      const settled = (): void => {
        response.off('finish', settled)
        response.off('close', settled)
        responseTails.delete(tail)
        resolve()
      }
      response.once('finish', settled)
      response.once('close', settled)
    }
    const server = new Server(
      { name: 'DSH tools', version: '1.0.0' },
      {
        capabilities: { tools: {} },
        instructions: scopedInstructions,
      },
    )
    sessions.add(server)
    register(server)
    const transport = new NodeStreamableHTTPServerTransport({ enableJsonResponse: true })
    response.on('close', () => {
      sessions.delete(server)
      void server.close().catch(() => undefined)
    })
    void server
      .connect(transport)
      .then(() => transport.handleRequest(request, response))
      .catch(() => {
        if (!response.headersSent) response.writeHead(500).end()
        else response.end()
      })
  })
  let port = 0
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject)
      const address = http.address()
      if (address === null || typeof address === 'string') return reject(new Error('ACP_TEAM_LISTEN_FAILED'))
      port = address.port
      resolve()
    })
  })
  const url = `http://127.0.0.1:${port}${path}`
  const servers: acp.McpServer[] =
    capabilities?.mcpCapabilities?.http === true
      ? [{ type: 'http', name: serverName, url, headers: [] }]
      : [
          {
            name: serverName,
            command: process.execPath,
            args: [fileURLToPath(new URL('../../runtime/session/team-mcp-stdio.js', import.meta.url))],
            env: [
              { name: 'DSH_ACP_TEAM_MCP_URL', value: url },
              { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
            ],
          },
        ]
  return {
    servers,
    async close(graceMs: number) {
      const closed = new Promise<void>((resolve) => {
        http.close(() => resolve())
      })
      await waitWithin(Promise.allSettled([...responseTails]), graceMs)
      http.closeAllConnections()
      await waitWithin(closed, graceMs)
      await waitWithin(Promise.allSettled([...sessions].map((server) => server.close())), graceMs)
    },
  }
}
