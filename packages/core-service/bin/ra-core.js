#!/usr/bin/env node
// 独立核心服务的入口 shim：转发到构建产物。
import('../dist/cli.js')
  .then(module => module.main(process.argv.slice(2)))
  .catch(error => {
    console.error('核心服务启动失败，请确认已运行 pnpm build')
    console.error(error)
    process.exit(1)
  })
