# PRPLL Docker

使用 Docker 一键部署 [PRPLL](https://github.com/preda/gpuowl)（GPU 梅森素数 PRP/证明测试）和 [AutoPrimeNet](https://github.com/tdulcet/AutoPrimeNet)（PrimeNet 任务自动领取与结果上报）

（目前）仅支持 CUDA！

## 目录结构

```
.
├── .github/workflows/     # CI/CD
├── AutoPrimeNet/          # AutoPrimeNet 镜像构建
├── PRPLL/                 # PRPLL 镜像构建
├── monitor/               # 监控面板
├── start.sh               # 初始化和启动脚本
└── docker-compose.yml     # 服务编排
```

## 环境要求

- NVIDIA GPU
- Docker 及 [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
- Linux 主机（Windows 请使用 WSL2，实测能跑）

## 快速开始

直接运行启动脚本：

```bash
./start.sh
```

首次运行时会自动构建镜像并进入 AutoPrimeNet 交互式配置，请按提示填写 PrimeNet 用户名等信息

配置完成后会在 Docker 卷 `gimps-data` 中生成 `prime.ini`。 再次运行脚本即以后台方式启动服务

也可以手动操作：

```bash
# 首次配置（已有卷会复用）
docker volume create gimps-data
docker compose build
docker compose run --rm autoprimenet --setup --prpll -w /opt/autoprimenet/data/ -l prime.ini

# 启动服务
docker compose up -d

# 查看日志
docker compose logs -f
```

## 服务说明

| 服务 | 作用 | 网络 |
| --- | --- | --- |
| `prpll` | GPU 端执行 PRP 测试，使用 `gimps-data` 卷 | 无需网络 |
| `autoprimenet` | 从 PrimeNet 领取任务、监测 PRPLL 进度并上报结果 | 正常网络 |
| `monitor` | 实时监控面板 + 任务队列管理（暂停/恢复/取消/添加/导入） | 正常网络 |

三个服务共享同一个 `gimps-data` 卷：AutoPrimeNet 负责写入 `worktodo.txt` 并从 `results.txt` 读取结果，PRPLL 负责实际计算

## 监控面板安全（可选）

面板的队列管理接口（暂停 / 恢复 / 取消 / 添加 / 导入）默认不设访问控制，若部署在可被局域网其他设备访问的主机上，建议设置访问令牌：

```bash
export MONITOR_TOKEN=换成你的随机令牌
docker compose up -d monitor
```

设置后所有 `POST /api/*` 请求都必须携带 `x-auth-token` 请求头，否则返回 401。

## 数据目录

启动脚本自动创建或复用外部卷 `gimps-data`。多套实例应分别配置独立卷，避免共用队列。主要文件：

- `prime.ini` — AutoPrimeNet 配置（用户名、工作偏好、每轮检查间隔等）
- `config.txt` — PRPLL 命令行参数（如 `-use INPLACE=1`、`-use CARRY64=1`）
- `worktodo.txt` / `results.txt` — 待测任务 / 计算结果
- `<exponent>/` — 各指数的证明文件与临时文件
- `autoprimenet.log` / `gpuowl-*.log` — 日志，监工用

## 回归测试与镜像发布

使用 Node.js 24 运行 `node --test monitor/*.test.js`，使用 Bash 运行 `bash monitor/deploy.test.sh`。测试使用临时目录和模拟 Docker 命令。PR 和 fix 分支只运行检查。默认分支发布 latest 镜像，版本标签保留语义化版本发布流程。

## 相关链接

- [PRPLL](https://github.com/tdulcet/PRPLL) — GPU 梅森素数测试程序
- [AutoPrimeNet](https://github.com/tdulcet/AutoPrimeNet) — PrimeNet 自动化工具
- [PrimeNet](https://www.mersenne.org/) — GIMPS 任务分配服务器

项目 + README by [DeepSeek](https://chat.deepseek.com) + [人](https://space.bilibili.com/431304449)
