# ssh-pi MCP server

通过原生 OpenSSH 连接远程 Linux 主机（如树莓派），执行远程命令、读写文件、列目录、查系统信息。复用了本机的 `~/.ssh/config`、SSH 密钥和 `known_hosts`，不需要在仓库里放任何凭据。

`server.js` 是唯一实现（stdio MCP server，Python 不需要，Node.js 即可）。三份 `.example` 是配置模板，按你用的 agent 复制一份到本地；模板带注释，复制后按注释改路径和主机名。

## 按 agent 选择模板

| 你用的 agent | 模板 | 复制到 | 备注 |
|---|---|---|---|
| Claude Code / CodeBuddy CLI | `.mcp.json.example` | `<仓库根>/.mcp.json` | 两家共用项目根的同名文件 |
| WorkBuddy | `workbuddy.mcp.json.example` | `<仓库根>/.workbuddy/mcp.json` | `.workbuddy/` 已被 git 忽略，本地文件不会入库 |
| opencode | `opencode.json.example` | `<仓库根>/opencode.json` | 若已有该文件，把 `mcp.servers.ssh-pi` 段合并进去 |

不要三份都复制——只有对应的那份会被加载。其他 agent（Cursor、Cline 等）目前未提供模板。

## 必须改的两处

1. **主机名**：`PI_SSH_HOST` 模板里是占位符 `<your-pi-host>`，**必须换成你自己的值**——填 `~/.ssh/config` 里的别名，或 `user@host`（例如 `shawn@192.168.1.10`）。`server.js` 没有默认主机，未设置时 server 仍能启动，但调用任何 `ssh_*` 工具都会返回明确错误提示。不需要单独的用户名变量：SSH 别名本身已封装 `User`，`user@host` 写法也会覆盖 config 里的 `User`。
2. **路径**：模板里的路径按注释换成你 clone 仓库后的实际位置。Claude Code / CodeBuddy CLI 可用 `${PI_REPO_ROOT:-.}` 自动拼；opencode 用 `cwd: "."` 相对 workspace 解析；WorkBuddy 文档未说明变量展开，失败就改绝对路径。

Windows 上若 `node` 不在 PATH，把 `command` 改成 `node.exe` 的绝对路径（例如 `C:\Program Files\nodejs\node.exe`）。

`ssh_list_dir` 的 `path` 不传时列出当前目录（SSH 下即远程用户的 home）。需要看别处就显式传路径。
