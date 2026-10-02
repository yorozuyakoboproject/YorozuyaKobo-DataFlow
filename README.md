# 串口工作台

纯 JavaScript 的 Web Serial 串口工作台。页面直接在浏览器中连接串口，支持参数配置、文本/HEX 收发、可选毫秒时间戳的日志、复制和 TXT 导出，并提供中文/English 界面。关闭时间戳后，日志按串口数据自身的 CR/LF 换行显示。

## 运行

需要桌面版 Chrome 或 Edge。Web Serial 需要安全上下文，请使用 localhost 或 HTTPS：

```text
npm start
```

然后打开 <http://127.0.0.1:4173>。选择串口并配置参数后即可连接设备。

也可以将这些静态文件部署到任意 HTTPS 静态站点，不需要后端或依赖安装。

## 检查

```text
npm test
npm run test:browser
```
