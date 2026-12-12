# CoCell Helm 330 启动故障复盘

2026-12-12，时间均为 UTC+8。代码基线为 master `4a3873e6`。

## 结论

故障镜像 `sha256:8f3b7594` 内有 2668 个依赖文件对 UID 1000 不可读。`node_modules/tsx/package.json` 为 root 所有、0600，`dist/loader.mjs` 为 root 所有、0700。Node.js 22.18.0 在预加载 tsx 时无法读取包入口信息，尝试解析不存在的 index.js，进程在监听端口前退出。两个容器的真实日志相同，以下为脱敏摘录。

```text
Error: Cannot find package '/app/node_modules/tsx/index.js' imported from /app/
    at legacyMainResolve (node:internal/modules/esm/resolve:204:26)
    at packageResolve (node:internal/modules/esm/resolve:777:12)
  code: 'ERR_MODULE_NOT_FOUND'
```

同一镜像用 root 可加载 tsx，用 1000:1000 复现上述错误，直接读取 package.json 得到 `EACCES: permission denied`。已确认安装层保留了受限权限，无法从镜像追溯最初产生这些权限的具体进程。

## 事件与恢复

- 15:27:49，原始事件显示网关 Pod 后缀 c5v9r 拉取 8f3b7594，15:28:04 进入 BackOff。15:33:04 回滚时新建的 b2vmt 拉取 1ca1856f，启动当秒有一次 Unhealthy，随后就绪。两次探针失败属于不同 Pod。
- 15:40:39，使用 Helm 330 保存的 values 和当前 chart，先比对 dry-run 与历史 manifest，再以 wait=false 升级为 332。主应用 z2rqr 和网关 bnxs9 均使用 8f3b7594，分别抓取当前容器日志。旧主应用两个副本保持就绪，网关使用 Recreate，有短时中断。
- 15:40:57，立即执行 `helm rollback co-cell 329 --wait`，生成 333。333 与 329 的 manifest 逐字节相同。三个 Pod 的实际 imageID 均为 1ca1856f，主应用两个副本 /healthz 均返回 200，网关返回 204。

## 定位和修复

- `deploy/helm/co-cell/templates/deployment.yaml:63,77` 和 `host-gateway.yaml:21,34` 均以 1000:1000 启动 Node 并预加载 tsx。故障早于 #174 的 `backend/index.ts:73` provider 选择、同文件第 320 行 webState.init、`backend/infra/storage/web-state.ts:108` 的托管模式分支，以及 `backend/host-runtimes/gateway-main.ts:11-16` 的存储和网关初始化。#175 的会话分页逻辑也尚未执行。
- `deploy/scripts/k8s/deploy-co-cell.sh:176` 允许覆盖 Dockerfile。本机使用 Git 忽略的 `deploy/local/co-cell.cached.Dockerfile:22-23`，与默认 `deploy/web/Dockerfile:22-23` 都以 root 安装依赖。后续 COPY 的 chown 只影响复制的源码。两处均在缓存挂载结束后对缺少其他用户读权限的依赖执行 `chmod a+rX`，不增加写权限。本机另将源码 COPY 对齐默认文件的 1000:1000 所有权。自定义文件只在本机修改，其他安装若也覆盖 Dockerfile，需同步权限修复。
- `deploy/scripts/k8s/deploy-co-cell.sh:190` 在 push 前运行 `test-web-startup.sh`，以 1000:1000 断网加载 tsx 和两个真实入口，断言到达缺少凭据的配置校验。失败即终止，覆盖自定义 Dockerfile。

## 验证范围

故障镜像启动测试退出 1。实际自定义 Dockerfile 复用原安装缓存重建，测试退出 0，UID 1000 不可读依赖数降至 0，tsx 两个文件分别为 0644 和 0755。单独执行 chart 的两条 Node 命令也均到达预期配置校验。修复镜像仅本地验证，未推送或部署，未验证带真实凭据的完整启动。

默认 Dockerfile 构建也通过同一启动测试。`pnpm typecheck`、`pnpm build`、两个脚本的 `bash -n` 均通过。以下命令通过 49 项测试，无失败、跳过或取消。

```sh
node --import tsx --test backend/infra/storage/web-state.test.ts backend/host-runtimes/registration.test.ts backend/sessions/history.test.ts
```
