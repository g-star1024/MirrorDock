import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initRuntimeLogging } from "./logging";

// X10-175：在 React 渲染前挂上全局错误采集（console.error/warn + 未捕获异常），
// 把诊断信息落到本机日志文件，供设置中心「运行日志」导出定位问题。
initRuntimeLogging();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
