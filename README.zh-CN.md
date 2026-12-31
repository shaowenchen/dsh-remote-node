# dsh-remote-node

[English](./README.md) | 简体中文

把一台**远程机器**变成 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
（`dsh`）的执行世界。

远程机器通过 dsh 已经暴露的 Web 入口**主动向外**连接到 dsh。此后，agent 读写文件、执行
shell 命令、打开终端、使用语言服务器，全部发生在那一台机器上；而 agent 循环、模型调用、
会话状态以及插件仍然留在宿主（host）侧。

不需要入站端口，不需要公网地址，远程侧也不需要做 NAT 穿透。

---

## 它能做什么

dsh 运行的 agent 会读取文件、执行命令、打开终端。默认情况下，这些操作都发生在**运行 dsh
的那台机器**上。本项目把这些工作挪到了另一台机器。

| | 没有本项目 | 使用本项目 |
|---|---|---|
| `ctx.fs` — 读、写、编辑 | dsh 宿主机的磁盘 | 节点（node）的磁盘 |
| `ctx.subprocess` — 命令、终端、LSP | dsh 宿主机的进程 | 节点的进程 |
| agent 循环、模型调用、会话状态 | dsh 宿主机 | dsh 宿主机（不变） |

意义在于：你可以把 harness 留在凭据、会话和模型访问权限所在的地方，而真正的工作发生在
别处——一台配置更强的机器、一台装好了合适工具链的机器，或者一台你被允许操作的机器。

问 agent「那台机器还剩多少磁盘空间？」，它执行的 `df` 会跑在**节点**上，而不是宿主上。
整个功能就是这件事。

## 工作原理

dsh 的架构里本来就有两条能力接缝（seam），两者合起来定义了**一个执行世界**：

| 接缝 | 覆盖范围 |
|---|---|
| `ctx.fs` | 读、写、编辑、列目录、元数据 |
| `ctx.subprocess` | 命令、终端、语言服务器 |

更高层的能力都组合在这两条接缝之上，不需要指名某个 provider——所以只要把这两个 provider
一起换掉，就能移动整个执行世界，而不用改动 bash、PTY 或 LSP。

```
        ┌───────────────────────────────────────────────────────┐
        │  dsh host                                             │
        │                                                       │
        │  webServer  :3080                                     │
        │    ├ /api/remote.mux   ← browser mux                  │
        │    └ /node/v1          ← node channel                 │
        │                                                       │
        │  ctx.nodeRegistry ── dsh-remote-node            │
        │  ctx.fs ........... dsh-remote-node/fs          │
        │  ctx.subprocess ... dsh-remote-node/subprocess  │
        └───────────────────────▲───────────────────────────────┘
                                │ wss, dialled OUT by the node
        ┌───────────────────────┴───────────────────────────────┐
        │  remote machine — dsh-node agent                      │
        │  filesystem · processes · terminals                   │
        └───────────────────────────────────────────────────────┘
```

整条链路是这样：你让 agent 做一件事 → agent 调用它的 `bash` 工具 → `dsh-bash-local` 调用
`ctx.subprocess`（它从不直接 import `child_process`，一切都经过这条接缝）→ **本包的
`./subprocess` 入口**通过通道转发 → 节点上的 agent 执行。每一跳都是接缝替换，所以上面
的调用方都不需要知道执行到底发生在哪里。

**所有逻辑流共用一条 WebSocket**，靠 `streamId` 做多路复用。控制帧是 JSON 文本；负载帧是
二进制，并带有它所属通道的标记（`stdout` / `stderr` / `stdin` / `opaque`），因此同一个
进程的不同输出流可以区分开。路径是在**节点上**按节点自己的路径命名空间解析的——宿主从不
对远程路径做 normalize、join 或 realpath，因为一旦节点是 Windows 或大小写不敏感的文件
系统，这种做法立刻就会出错。

**输出有意分成两种投递方式**，因为两条接缝对输出形态的约定不同：

- **被收集的进程输出采用拉取模式。** 这条接缝的读取器按偏移量寻址并且是同步的
  （`readFrom(fromByte)`），因此节点维护一个有界窗口，适配器按需请求增量。
- **终端输出采用推送模式。** 接缝把它暴露为 `Readable`，所以帧在到达时直接流出，终端
  退出时读取器随之结束——靠的是显式的 `op.payloadEnd`，而不是超时。

两个适配器都针对 dsh 的**真实**本地后端（`dsh-fs-local`、`dsh-subprocess-local`）跑同一
组操作做测试，因此「和本地运行表现一致」是被验证过的，而不是口头声称。也正是因为这层
对比，有些细节会和上游逐字节一致——比如输出上限会精确裁剪到调用方给定的 limit，即使
需要切到某个 chunk 中间，因为本地后端就是这么做的。

**注册是单槽位（single-slot）的。** 两个 agent 同时驱动一台机器会互相破坏，因此第二个
连接会被以 `busy` 拒绝，而不是合并。这是唯一一种可重试的拒绝：现任 agent 一关闭，槽位
就会释放，被拒绝的 agent 会等待并重新连接，而不是直接退出。因此节点上即使误跑了重复的
agent 也会保持存活——但请参考[每个节点只跑一个 agent](#在节点上)，因为重复运行终究
不是应该放着不管的状态。

## 安装

宿主插件从 GitHub 安装进 dsh profile；节点 agent 单独安装在成为执行世界的那台机器上。

### 环境要求

| | 要求 | 用途 |
|---|---|---|
| **dsh CLI 和 pnpm** | 宿主 | 从 GitHub 安装和更新插件 |
| **Node 22+ 和 npm** | 节点 | 构建并运行 `dsh-node` |
| `sh`、`curl`、`tar` | 节点 | 下载并解包源码 |

宿主不需要本地构建：`lib/` 已随仓库发布。节点上的 `npm` 会从公共 registry 拉取，并且
需要在 `$XDG_CACHE_HOME` 下准备几百 MB 的临时空间用来构建。

<details>
<summary>用 nvm 安装 Node 22</summary>

`nvm` 把 Node 装在你的家目录里，因此不需要 root，也不需要发行版软件包。Node 22 是本项目
的最低要求；24（当前 LTS）是更好的默认选择。

这里的 `PROXY` 和下文用法相同——能访问 GitHub 时留空，不能访问时填一个前置镜像。
**要设置在 nvm 安装器之前，而不是之后：nvm 自己也要从同一个被墙的 host 拉取
`nvm.sh`，而它自己的安装器没有代理选项。**

```sh
PROXY=  # 如果 github.com 不可达，例如 https://ghproxy.example.com

# -- nvm --
# METHOD=script 直接下载脚本而不是 git clone，这样即使没有 git 也能装。
# PROFILE=/dev/null 可以避免它修改你的 rc 文件。
# nvm 自己会从 raw.githubusercontent 下载 nvm.sh、nvm-exec 和 bash_completion，
# 而且没有代理选项——所以镜像必须作用在安装器自己的命令行上，而不只是 nvm 命令上。
curl -fsSL "${PROXY:+$PROXY/}https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.7/install.sh" \
  | sed "s#https://raw.githubusercontent.com#${PROXY:+$PROXY/}https://raw.githubusercontent.com#g" \
  | METHOD=script PROFILE=/dev/null bash

export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"

# -- Node --
# 在同样连不上 github 的网络里，nodejs.org 也经常不可达。把 nvm 指向镜像——
# 镜像提供官方预编译二进制，不需要编译，也不需要工具链。
export NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node

nvm install 22        # 也可以装 24，即当前 LTS
node -v               # v22.x
npm -v
```

`PROXY` 为空时那个 `sed` 什么也不改，所以同一段代码在正常网络环境下无需修改即可运行。

让它在新开的 shell 里也生效——追加到 `~/.bashrc`（或 `~/.zshrc`）：

```sh
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
```

如果 `npm install` 之后是在 registry 上失败而不是在 GitHub 上失败，也给 npm 配一个镜像
——那是和 GitHub 不同的一条网络路径：

```sh
npm config set registry https://registry.npmmirror.com
```

</details>

`dsh-node` 本身就是一个 Node 程序，因此节点在构建和*运行*时都需要 Node 22+。

下面节点安装相关的代码块都以空的 `PROXY` 开头。**如果那台机器访问不了
`github.com`——通常是中国大陆的网络——就把它设为一个前置镜像**，例如
`https://ghproxy.example.com`；否则留空。

### 在 dsh 宿主上

从 GitHub 安装插件（默认 `master` 分支）：

```sh
dsh plugin --profile web add github:shaowenchen/dsh-remote-node
```

`dsh plugin` 会把包安装进 profile 的 `node_modules`，并把 `dsh-remote-node` 加进
`dsh.profile.bundles`（包声明了 `dsh.bundle.patch`）。之后重启 dsh。要固定某个提交，
在源地址后追加 `#<commit>`。

### 本地开发与升级

本插件已废弃 `link:` / `file:` 本地安装方式，profile 必须从 GitHub 安装
`dsh-remote-node`。本地 checkout 里的改动只有推送后才会生效：

```sh
git push origin master
dsh plugin --profile web update dsh-remote-node
```

如果 profile 里还记录着本地依赖，替换一次：

```sh
dsh plugin --profile web remove dsh-remote-node
dsh plugin --profile web add github:shaowenchen/dsh-remote-node
```

profile 的依赖必须写成
`"dsh-remote-node": "github:shaowenchen/dsh-remote-node"`，且
`node_modules/dsh-remote-node` 必须是 GitHub 复制下来的实体目录，不能是软链接。
请在无会话运行时执行这些命令，然后重启 dsh。

### 升级

```sh
dsh plugin --profile web update dsh-remote-node
# 或者重新执行安装命令：
dsh plugin --profile web add github:shaowenchen/dsh-remote-node
```

### 配置辅助脚本

`scripts/install-host.sh` 会用 `dsh plugin` 从 GitHub 安装/更新插件，并把
[配置](#配置)一节里的执行世界配置（生成凭据、适配器、禁用宿主 provider）写入
`$DSH_HOME/profiles/web/cordis.patch.yml`：

```sh
curl -fsSL https://raw.githubusercontent.com/shaowenchen/dsh-remote-node/master/scripts/install-host.sh \
  | sh -s -- --cwd /data/.dsh-remote-node
```

**`--cwd` 是节点上的路径**，属于节点的命名空间，而不是这台机器的。它默认指向
`$HOME/.dsh-remote-node`，对大多数场景都合适；如果工作应该放在别处（比如挂载的卷），
就显式传入：

```sh
curl -fsSL https://raw.githubusercontent.com/shaowenchen/dsh-remote-node/master/scripts/install-host.sh \
  | sh -s -- --cwd /data/.dsh-remote-node
```

这个目录会由节点上的 agent **在缺失时创建**（包括各级父目录），所以不需要手工准备。
无法写入的路径会在启动时报出来，而不是等到第一条命令才暴露。

关于默认值还有两点说明。开头的点号意味着 `ls` 和大多数文件选择器都会把它隐藏起来，
对于一个由工具自己管理的目录来说这是有意为之——如果你更想直接浏览自己的工作，`--cwd`
可以接受任意路径。另外，它刻意没有采用 `/srv/workspace`：这个路径在示例里很常见，却
在哪里都不保证存在——`/srv` 是 Linux 的约定，macOS 根本没有这个目录；而在 Linux 上它
虽然存在却是空的，所以这个路径在任何平台上默认都不存在。

### 在节点上

在**将成为执行世界的那台机器上**运行下面的命令，然后连接它：

```sh
PROXY=  # 如果 github.com 不可达，例如 https://ghproxy.example.com

curl -fsSL "${PROXY:+$PROXY/}https://raw.githubusercontent.com/shaowenchen/dsh-remote-node/master/scripts/install-node.sh" \
  | sh -s -- --bin-dir ~/.local/bin --proxy "$PROXY"
```

环境要求见[环境要求](#环境要求)；这里值得再强调一遍的是：`node` 和 `npm` 必须在
**非交互式** shell 的 `PATH` 里。`$SHELL` 只会在「`node` 是由登录 rc 文件（nvm）放进
`PATH` 的」这种情况下作为*回退*被参考，所以 `SHELL` 未设置的宿主（容器、Kubernetes
Pod）没问题，但那种只有交互式 shell 里才定义了 `node` 的机器就不行。

然后连接它。这里的 `wss://` 是宿主的公网地址，不是本机端口：

```sh
dsh-node --url wss://<host>/node/v1 \
  --credential <install-host.sh 打印出来的值> \
  --cwd ~/.dsh-remote-node
```

连接成功后它会输出 `registered as <nodeId> (generation 1, cwd ...)`，并在断线后带退避
重连。`dsh-node --describe` 会打印这台机器的身份信息，但不建立连接。

**每个 node id 只跑一个 agent。** 通道是单槽位的，而 node id 默认取这台机器的主机名，所以
同一个 id 的第二个 agent 会被以 `busy` 拒绝。这种拒绝会被重试而不是当成致命错误——agent
会等待槽位而不是退出——但两个竞争者反复争抢同一个槽位不是应该放着不管的状态。常见原因
是 supervisor 启动了一个 agent，而之前手工用 `nohup`/`ssh` 起的那个还活着；可以这样检查：

```sh
pgrep -af agent-cli.js   # 期望只有一行
```

<details>
<summary>用 pm2 保持常驻</summary>

任何 supervisor 都可以，`pm2` 之所以需要特别说明，是因为凭据会落到哪里，以及 `dsh-node`
到底是什么。

**不要把凭据放在命令行里。** 任何能执行 `ps` 的东西都能读到 `--credential` 参数，而且
pm2 还会把自己的命令行写进 dump 文件——一枚 bearer token 就被留在了你不会想到去查看的
地方。改用 `--credential-file`；它是同一个值，以 `0600` 权限静态保存在文件里：

```sh
# 子 shell 的 umask 才能让文件是 0600——没有它，重定向会先以所有人可读的权限
# 创建文件，在你想起 chmod 之前就已经泄露
(umask 077; printf '%s\n' '<install-host.sh 打印出来的值>' > ~/.dsh-node-credential)

pm2 start ~/.local/bin/dsh-node --name dsh-node --interpreter none -- \
  --credential-file ~/.dsh-node-credential \
  --url wss://<host>/node/v1 \
  --cwd ~/.dsh-remote-node

pm2 save    # 否则进程列表撑不过重启
```

**环境变量并不能绕开这一点。** pm2 会从磁盘读取 `--env` 和 `ecosystem.config.js`，并把
两者都记录进 dump，所以把 token 挪进环境变量只是换了一层间接方式，泄露本质相同。除了
上面的文件之外，任何交给 supervisor 的 secret 都应该由它在启动时从 `0600` 的来源读取。

**只由一个 supervisor 启动它。** pm2 的失败自动重启正是 `busy` 重试存在的场景，也正是
绝不能翻倍的场景——手动跑的 `dsh-node`，或者在 pm2 旁边再挂一个 supervisor，都会留下
两个 agent 来回争抢节点的单个槽位。要跑的就是上面的 `pgrep` 检查。

**`--interpreter none` 和 `--` 是 pm2 的语法，不是 dsh-node 的。** `dsh-node` 是一个
包着 `agent-cli.js` 的 `sh` 包装脚本，解释器路径由安装器写死，所以它是要被直接执行的，
而不是当作 JavaScript 来运行；`--` 则是告诉 pm2：它后面的所有内容都属于 agent，不属于
pm2。

</details>

两台机器共享同一个主机名时，也会以同样的方式永久冲突，因为双方都永远不是唯一的占用者。
这种情况下给其中一台显式指定 `--node-id`；同一台主机上放两个不同的 id 也「能跑」，但
那是两个执行世界在争抢同一台机器，而单槽位规则存在的意义就是防止这种情况。

不过，被拒绝不一定意味着有重复的 agent。槽位是在**宿主**发现上一个连接已经消失时才释放
的；如果对端死得不够干净（进程被 kill、链路断开），宿主要等到心跳判定失败才会发现——
最长 `2 × heartbeatIntervalMs`。重启后几秒内出现的 `busy` 拒绝属于这个窗口，不是第二个
agent，重试会自行解决。如果一台机器由 supervisor 管理，就只保留一个设置为失败自动重启
的 supervisor；agent 只有在重试也无法解决的拒绝（协议不匹配或凭据错误）时才会以非零
状态退出。

凭据必须与宿主插件配置里的那个一致。如果你用了 `install-host.sh`，它会生成一个并打印
出来；同一个值也保存在 `$DSH_HOME/node-credential`。生成的凭据是 32 位 `[A-Za-z0-9]`，
长度足够短，可以直接手动粘贴到这里。如果两端都没有提供任何凭据，通道就不做认证，宿主
会在每次注册时把这一点说出来。

### 卸载

```sh
PROXY=  # 如果 github.com 不可达，例如 https://ghproxy.example.com

# 在宿主上——删除插件的软链接以及它添加的配置项。
curl -fsSL "${PROXY:+$PROXY/}https://raw.githubusercontent.com/shaowenchen/dsh-remote-node/master/scripts/uninstall.sh" \
  | sh -s -- --host

# 在节点上——删除命令和缓存的源码。
curl -fsSL "${PROXY:+$PROXY/}https://raw.githubusercontent.com/shaowenchen/dsh-remote-node/master/scripts/uninstall.sh" \
  | sh -s -- --node
```

不带参数时，它会撤销当前存在的那一半。**之后要重启 dsh**——patch 层是在启动时读取的，
所以在重启之前，运行中的宿主会继续挂载这个插件。

它刻意保留的东西：工作目录（里面是 agent 的工作成果——用 `--purge-workspace` 可以删
掉）、生成的凭据（secret 不该由脚本来删除），以及你自己写的任何 patch 条目。它只删除
带有安装器自己的标记注释的行，并且拒绝删除不是它生成的 `dsh-node`。

## 配置

宿主安装器写入的配置如下：

<details>
<summary>它写入的配置</summary>

```yaml
- insert:
    - id: node-registry
      name: 'dsh-remote-node'
      config:
        cwd: ~/.dsh-remote-node  # 节点上的工作目录
        credential: <由安装器生成>  # agent 必须出示的凭据
        heartbeatIntervalMs: 2000  # 心跳间隔和 pong 截止时间
        onDisconnect: orphan       # orphan | terminate（断线时终止节点进程）
    - id: fs-node
      name: 'dsh-remote-node/fs'          # 提供 ctx.fs
    - id: subprocess-node
      name: 'dsh-remote-node/subprocess'  # 提供 ctx.subprocess

# 只能存在一个执行世界。把宿主自己的 provider 和节点的一起挂着是组合错误，
# 不是回退方案——而且最终哪一个生效会悄悄决定 agent 的工作发生在哪里。
#
# 需要禁用的 id 是这个 profile 实际挂载的那些。发布自带的 web 和 headless
# profile 里用的是 `fs-sandbox`（它包了一层 fs-local）和 `subprocess`；
# `fs-local` / `subprocess-local` 作为包存在，但不是那里的 id，所以写它们
# 什么也禁不掉。可以用下面的命令确认：
#   dsh --profile <name> --dump-config | grep -E 'id: (fs|subprocess)'
- id: fs-sandbox
  disabled: true
- id: subprocess
  disabled: true

# 宿主的 sandbox 无法约束节点。
#
# `dsh-sandbox-local` 会按 dsh 运行所在机器的平台（也就是宿主）挑选它的
# 限制执行器（macOS 上是 Seatbelt，Linux 上是 bwrap 或 Landlock）。但它包裹的
# 命令随后是在节点上执行的。在 macOS 宿主驱动 Linux 节点的情况下，就变成每条
# 命令都被 `sandbox-exec`（一个 macOS 专属的二进制）包裹，于是每条命令都以
# `spawn sandbox-exec ENOENT` 失败。
#
# 节点无法被宿主的 provider 沙箱化，所以二选一：
#
#   * 用完全访问模式运行 agent，让它走不设限的路径（当模式是
#     `danger-full-access` 时，`dsh-bash-sandbox` 会退回普通的本地执行器）。
#     如果节点是你自己的机器，并且 agent 本来就被信任可以操作它，这很合适：
#
#         DSH_PERMISSION_MODE=danger-full-access dsh web
#
#   * 或者挂载一个面向节点平台的 sandbox provider，而不是禁用任何东西——
#     这条接缝本身就是一种能力，而本包只是可能的 provider 之一。
#
# 在这两者之一到位之前，节点会先报告通道正常，然后每条命令都以「找不到可执行
# 文件」的错误失败，而错误提到的名字还是错的。
```

</details>

两个适配器没有必填选项。它们接受 `cwd` 但会忽略它：工作目录归节点所有，registry 里已经
带了。只挂载你需要的适配器——各个入口彼此独立。

**命令在哪里执行。** 宿主会发送它自己认为的工作目录——shell 层传的是会话工作区，一个
宿主视角下的路径（`$HOME/project`）。节点拿这个路径去对照自己的文件系统：如果那里确实
存在，就照原样使用；如果不存在，就回退到启动 agent 时所在的目录。所以一个普通会话无需
任何人了解远程的目录布局就能工作，而指名一个真实存在的远程目录时，它也仍然就是那个目录。

## 用法

### 然后直接和它对话

节点注册完成之后，**你不需要额外调用什么。** 照常和 agent 说话，它的工具就会在远程机器
上执行。

读取——在节点上跑 `df`、`free`、`top`，因为 `ctx.subprocess` 由那里提供：

> 工作区那台机器还剩多少磁盘空间？

写入——修改节点的磁盘，因为 `ctx.fs` 由那里提供：

> 把 `config.yaml` 改名为 `config.yml`，并更新相关引用。

交互就这么多。提示词不变，变的是工作最终落在哪里。节点断开时两者都会失败，而不会回报
宿主自己的数字——缺少节点就是一个失败的执行世界，永远不是回退。
详见 [SECURITY.md](SECURITY.md)。

## 开发与测试

代码在仓库根目录，要求 Node **22+**（`engines`）。测试套件使用 Node 内置的 test
runner，它会自己剥离 TypeScript 类型——不需要额外安装测试框架。

```sh
npm ci
npm run typecheck   # tsc --noEmit
npm test            # node --test 运行 tests/*.spec.ts
npm run build       # 生成 lib/ 和 lib/types/
node lib/agent-cli.js --describe
```

`lib/` 会随仓库提交，这样从 GitHub 安装时直接就带有可运行的代码；修改源码后需要重新
构建，并把 `lib/` 和源码一起提交、推送，再更新 profile。

CI（`.github/workflows/ci.yml`）会跑同样的 typecheck、test、build 和 CLI 冒烟测试，
还会在 `NODE_ENV=production` 下执行一次安装，并检查每个包入口都能解析。

测试是 `tests/` 下的 `*.spec.ts`。它们优先使用真实的 socket、真实的 HTTP 服务器和真实的
`NodeAgent`，而不是 mock；其中 fail-closed 和 parity 两个测试套件是本项目的可执行契约：
断开的节点绝不能回退到宿主，两个适配器必须持续与本地后端保持一致。关于目录布局、约定
以及如何新增一个操作，见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 参与贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。简而言之：先写 fail-closed 测试；新增一个操作
意味着三处改动——协议词汇表、节点侧实现，以及转发它的适配器。

## License

MIT © shaowenchen — 见 [LICENSE](LICENSE)。
