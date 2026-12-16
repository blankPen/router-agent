/**
 * 核心服务自己的配置。
 *
 * 与宿主配置（通道凭据、运行时插件、模型接入）是两回事：
 * 这里只描述「工单怎么派、派给谁、在哪个项目上派」。
 *
 * 配置视图定义在 `@router-agent/core`：跨进程要用它，放 core 更合适。
 */

export {
  boundProject,
  defaultServiceConfig,
  findProject,
  type BindingConfig,
  type LlmConfig,
  type ProjectConfig,
  type RoutingConfig,
  type ServiceConfig,
} from '@router-agent/core/config.js'
