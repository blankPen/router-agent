import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { startCoreService } from '@router-agent/core-service/serve.js'
import { readCoreFile, serviceConfigOf, runCoreCli, parseCoreArgs } from '@router-agent/core-service/cli.js'
import { HttpCoreClient } from '@router-agent/core-service/client/http.js'
import { defaultServiceConfig } from '@router-agent/core-service/config.js'

describe('独立核心服务', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ra-core-standalone-'))
  })

  describe('服务自己的配置', () => {
    it('core_yaml_里的项目清单会被读进服务配置', () => {
      const path = join(dir, 'core.yaml')
      writeFileSync(path, [
        'token: s3cret',
        'service:',
        '  projects:',
        '    - name: router-agent',
        '      repo: /repos/router-agent',
        '      baseBranch: main',
      ].join('\n'))
      const file = readCoreFile(path)
      expect(serviceConfigOf(file).projects.map(project => project.name)).toEqual(['router-agent'])
    })

    it('没有_core_yaml_时用默认配置起服务', () => {
      expect(readCoreFile(join(dir, 'core.yaml'))).toBeNull()
      expect(serviceConfigOf(null).projects).toEqual([])
      expect(serviceConfigOf(null).policy).toEqual(defaultServiceConfig().policy)
    })

    it('指定_home_时配置文件跟着_home_走', () => {
      const options = parseCoreArgs(['--home', dir], { stdout: () => {}, stderr: () => {}, env: {} })
      expect(options?.configPath).toBe(join(dir, 'core.yaml'))
    })

    it('指定_config_时用那个文件而不是_home_下的', () => {
      const options = parseCoreArgs(['--home', dir, '--config', '/tmp/other.yaml'], {
        stdout: () => {},
        stderr: () => {},
        env: {},
      })
      expect(options?.configPath).toBe('/tmp/other.yaml')
    })
  })

  describe('不装宿主也能起服务', () => {
    it('独立起服务后_http_出口可用', async () => {
      const handle = await startCoreService({
        home: dir,
        config: serviceConfigOf(null),
        host: '127.0.0.1',
        port: 0,
      })
      try {
        const port = (handle.server.address() as AddressInfo).port
        const client = new HttpCoreClient({ baseUrl: `http://127.0.0.1:${port}` })
        expect(await client.listTickets()).toEqual([])
      } finally {
        await handle.close()
      }
    })

    it('配了令牌时_没有令牌的请求被拒', async () => {
      const handle = await startCoreService({
        home: dir,
        config: serviceConfigOf(null),
        host: '127.0.0.1',
        port: 0,
        token: 's3cret',
      })
      try {
        const port = (handle.server.address() as AddressInfo).port
        const client = new HttpCoreClient({ baseUrl: `http://127.0.0.1:${port}` })
        await expect(client.listTickets()).rejects.toThrow('auth:required')
      } finally {
        await handle.close()
      }
    })

    it('命令不是_serve_时给出用法并返回错误码', async () => {
      const errors: string[] = []
      const code = await runCoreCli(['start'], {
        stdout: () => {},
        stderr: message => errors.push(message),
        env: {},
      })
      expect(code).toBe(2)
      expect(errors[0]).toContain('ra-core serve')
    })
  })
})
