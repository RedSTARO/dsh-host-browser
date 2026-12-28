# 主机浏览器维护说明

本目录可单独构建。只需项目锁文件指定的开发依赖；运行时不读取其他本地插件的代码、设置、端口或浏览器状态。

- `index.js` 在 DSH 的 `connection.fetch` 注册唯一的 `POST /api/local-host-browser`，不另开端口。请求策略、转发与按标签和站点隔离的临时状态归 `browser.js`。注册失败和插件卸载都要释放实例。
- `src/panel.js` 只使用官方右栏的 `sidebarRightTabs`、槽位、语言服务和 React。每个页面实例通过 `useTabInfo().tab.signal` 识别关闭事件；隐藏或切换会话不会关闭页面。所有面板请求只走上述同源路由。
- `src/viewer.js` 转换文档，`src/dynamic.js` 转换脚本，两者只从 `src/web.js` 取公共 URL / 文本处理逻辑。`src/bridge.js` 序列化到沙箱内层，不能引用外部闭包，也不能在 DSH 主页面执行。

修改 `src/` 后运行 `npm run build`；构建先在内存中完成，校验成功后才替换 `client.js`。`node build.mjs --check` 只检查构建一致性。`npm run test:offline` 验证插件生命周期与网页转换，不打开套接字；`npm test` 另含只使用临时回环服务的集成测试。

将 `DSH_INSTALL_DIR` 分别指向 `0.3.0-rc.2` 和 `0.4.0-rc.1` 的 `@deepseek-ai/dsh` 目录再运行测试，可用对应发行版的 Connection、槽位注册表与官方右栏验证实际产物的注册和卸载。测试不连接正在使用的 DSH 服务。
