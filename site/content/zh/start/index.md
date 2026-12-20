# 快速开始

在同一份源码里运行第一次编辑、撤销，再打开浏览器示例。开发环境需要 Node.js 24 及以上版本和 pnpm 10.33.0。

**[禁止商用](https://github.com/advance-hub/drawma-editor-headless/blob/main/LICENSE)**。你可以出于非商业目的学习、修改和分享编辑器及示例。即使用户免费使用，也不得用于商业产品、企业内部业务工具或客户交付。

```sh
git clone https://github.com/advance-hub/drawma-editor-headless.git
cd drawma-editor-headless
pnpm install --frozen-lockfile
pnpm example
pnpm docs:build
pnpm docs:preview
```

## 刚才发生了什么？

安装后，第一条示例命令运行 [examples/basic.ts](https://github.com/advance-hub/drawma-editor-headless/blob/main/examples/basic.ts)。示例打开包含 `Hello` 的段落，保留前五个字符，在末尾插入感叹号，然后撤销、重做。终端会依次显示三行。

```text
Hello!
Hello
Hello!
```

打开 [localhost:4173](http://localhost:4173/drawma-editor-headless/) 或[在线演示](../#playground)，切到「操作」，修改一个字。再切到「快照」查看整篇文档。下载按钮可以把 JSON 保存到电脑。

## 接到自己的项目

当前版本提供源码，尚未发布到 npm。在刚刚克隆的仓库中打包。

```sh
pnpm pack:local
```

回到你的应用目录，把下面的路径换成生成的压缩包路径。

```sh
pnpm add /path/to/drawma-editor-headless-0.1.0.tgz
```

包内含 ESM 模块和类型声明。现在可以从 `@drawma/editor-headless` 导入 `DocumentEngine` 和 `DocumentSession`。需要 React 绑定时，由应用提供 React 19。
