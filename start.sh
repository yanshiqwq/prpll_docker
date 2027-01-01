#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# The external volume also holds running installations. Never recreate it.
docker volume create gimps-data >/dev/null
docker compose build
if docker compose run --rm --no-deps --entrypoint sh autoprimenet -c 'test -s /opt/autoprimenet/data/prime.ini || exit 42'; then
    docker compose up -d --no-build
    docker compose logs -f
else
    status=$?
    if [[ $status != 42 ]]; then exit "$status"; fi
    docker compose run --rm --no-deps autoprimenet --setup --prpll -w /opt/autoprimenet/data/ -l prime.ini
    echo "配置已写入 gimps-data 卷，再次运行即可启动服务"
fi
