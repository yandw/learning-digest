# Learning Digest 静态演示

用一门虚构课程展示 Learning Digest 的学习流程。可以浏览示例逐字稿、搜索片段、切换双语、从总结定位引用，以及在当前示例位置添加笔记。笔记在刷新后重置。页面没有音频和外部服务请求。

## 本地预览

在仓库根目录运行：

```sh
python3 -m http.server 4173 --bind 127.0.0.1 --directory demo/public
```

浏览器打开 [本地预览](http://127.0.0.1:4173/)。

## Vercel

导入仓库时，将 Root Directory 设为 `demo`，Framework Preset 选 Other，并为正式演示选择 `codex/demo` 作为 Production Branch。`vercel.json` 指定直接托管 `public`，跳过安装和构建。无需环境变量。使用 Git 集成部署前，需要先把演示分支推送到远端。

参考 [Vercel 构建配置](https://vercel.com/docs/builds/configure-a-build)。
