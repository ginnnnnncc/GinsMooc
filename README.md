# 不支持 spoc

# 反馈所需信息

反馈课程更新问题，需要提新 issue，带上课程 id、课程链接和测验截止时间，我会在截止时间前修，上班太忙了

# 插件简介

实现对于中国大学MOOC的
- 非在线测评题的自动答案查询，包括单选题、多选题、判断题、填空题、简答题，支持测验与作业及考试
- 互评阶段的自动评分、自动点评

下载地址：[Github release v2.2.2](https://github.com/ginnnnnn666/GinsMooc/releases/tag/v2.2.2)

在线使用：[GinsMooc](https://ginnnnnn.top/mooc/)

# 功能介绍

在测试准备页面，同意本页第三方请求后会检查课程是否就绪，必要时更新课程。

![](/public/extension-updating.png)

进入测验后，同意本页第三方请求后可点击“获取答案”。

![](/public/extension-single-choice.png)
![](/public/extension-multiple-choice.png)
![](/public/extension-completion.png)
![](/public/extension-homework.png)

作业互评支持一键评分、一键点评和合并填写。批量互评需要确认，最多提交 5 份。

![](/public/extension-auto-evaluate-1.png)
![](/public/extension-auto-evaluate-2.png)


# 安装介绍

下载安装包后，将其解压至文件夹内

在浏览器地址栏中输入`edge://extensions`（谷歌浏览器为`chrome://extensions`）

打开开发者模式

![](/public/extension-developer-mode.png)

点击“加载解压缩的扩展”，选择刚刚解压到的文件夹，即可开始使用

![](/public/extension-load-decompression.png)

## Firefox 构建与临时加载

使用 Node.js 22.18 或更高版本，在 `extension` 目录执行：

```sh
npm ci
npm run pack:firefox
```

在 Firefox 140 或更高版本打开 `about:debugging#/runtime/this-firefox`，选择“临时加载附加组件”，然后选择 `extension/artifacts/` 下的 XPI。临时扩展会在 Firefox 重启时卸载，永久安装需要 Mozilla 签名。

使用 `npm run build:chromium` 可生成 `extension/dist/chromium/`；使用 `npm run build:userscript` 可生成单文件油猴脚本 `extension/dist/userscript/ginsmooc.user.js`（可在 Edge / Chrome 138+ 通过脚本管理器的「允许用户脚本」免开开发者模式运行，也可在桌面 Firefox 中永久安装）。构建细节、油猴兼容边界、数据传输说明和测试方式见 [扩展开发文档](extension/README.md)。

## Star History

<a href="https://www.star-history.com/?repos=ginnnnnncc%2FGinsMooc&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=ginnnnnncc/GinsMooc&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=ginnnnnncc/GinsMooc&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=ginnnnnncc/GinsMooc&type=date&legend=top-left" />
 </picture>
</a>
