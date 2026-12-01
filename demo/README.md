# Learning Digest 系统演示

Demo 由现有 Web 学习库的 React 页面构建，包含学习列表、笔记汇总、资料详情、账号与用量、站点管理和插件关联 Web 页面。浏览器内的 mock API 提供示例课程、播客、网页、分段记录、整理中的逐字稿和带原文引用的学习纪要。学习库封面取自模拟课件截图。课程来源和时间戳会打开本地播放器与插件侧边栏演示，支持续播、暂停、拖动进度和点击逐字稿跳转。播放进度只在当前演示页内同步。

首次打开即进入演示账号。退出后可用 `learner@example.com` 和 `123456` 体验登录。收藏、编辑、删除、生成纪要和站点设置只修改当前页的模拟数据，刷新恢复初始样例。预置原文可回查，演示关联流程只生成模拟关联结果。

## 本地预览

在仓库根目录运行：

```sh
npm --prefix apps/web ci
npm --prefix apps/web run build -- --mode demo
python3 -m http.server 4173 --bind 127.0.0.1 --directory apps/web/dist-demo
```

打开 [本地预览](http://127.0.0.1:4173/)。

## Vercel

将 Root Directory 设为 `apps/web`，保留构建时访问仓库其他目录的选项（构建需要共享的 `contracts/platform-video-id.js`），Production Branch 选 `codex/demo`。`apps/web/vercel.json` 配置 Vite 的 demo 模式，发布 `dist-demo` 中的静态文件。无需后端服务或环境变量。

使用 Git 集成部署前，需将演示分支推送到远端。[Vercel 构建配置](https://vercel.com/docs/builds/configure-a-build)
