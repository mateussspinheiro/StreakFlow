#!/usr/bin/env bash
# Gera o pacote da Lambda streakflow-agent (Python 3.13, x86_64) e envia para a AWS.
# Rode no AWS CloudShell do Learner Lab, dentro da pasta streakflow-agent:
#   bash build.sh                      # só gera streakflow-agent.zip
#   bash build.sh deploy               # gera, envia para o S3 e atualiza a Lambda
set -euo pipefail

FUNCTION=streakflow-agent
BUCKET=mateus-pinheiro-profile-2026.2
KEY=deploy/streakflow-agent.zip
cd "$(dirname "$0")"

rm -rf package streakflow-agent.zip
# Baixa as rodas (wheels) de Linux x86_64 para Python 3.13, iguais ao runtime da Lambda.
python3 -m pip install -r requirements.txt -t package \
  --platform manylinux2014_x86_64 --platform manylinux_2_28_x86_64 \
  --implementation cp --python-version 3.13 \
  --only-binary=:all: --upgrade --quiet
cp agent.py lambda_function.py package/
# boto3/botocore já vêm no runtime da Lambda; remover deixa o pacote menor.
rm -rf package/boto3* package/botocore* package/s3transfer* package/__pycache__
(cd package && zip -qr ../streakflow-agent.zip . -x '*.pyc' '*/__pycache__/*')
echo "Pacote gerado: $(du -h streakflow-agent.zip | cut -f1)"

if [[ "${1:-}" == "deploy" ]]; then
  aws s3 cp streakflow-agent.zip "s3://$BUCKET/$KEY"
  aws lambda update-function-code --function-name "$FUNCTION" --s3-bucket "$BUCKET" --s3-key "$KEY" --query 'LastUpdateStatus' --output text
  echo "Código atualizado na Lambda $FUNCTION."
fi
