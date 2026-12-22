#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
test -f package.json
git diff --quiet -- src package.json package-lock.json || { echo "Hay cambios locales en el código. Se detuvo el despliegue."; exit 1; }
# PM2 puede alojar varios proyectos en el mismo VPS.
proceso=$(pm2 jlist | node -e '
const fs = require("fs");
const lista = JSON.parse(fs.readFileSync(0,"utf8")).filter(p=>{
 const env=p.pm2_env;
 return env.pm_cwd && require("path").resolve(env.pm_cwd)===process.cwd();
});
const nombres=new Set(lista.map(p=>p.name));
if(nombres.size!==1){ console.error("No hay un único servicio PM2 en esta carpeta. Revisá pm2 list.");process.exit(1); }
process.stdout.write(lista[0].name);')
[[ "$proceso" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ && "$proceso" != all && ! "$proceso" =~ ^[0-9]+$ ]]
npm run build
pm2 restart "$proceso"
for intento in {1..20}; do
  if curl -fsS --max-time 5 https://api.sistema.cortinovaok.com/api/pedidos/medios-pago | grep -q Transferencia; then
    echo "API de cuentas corrientes activa. Volvé a iniciar sesión."
    exit 0
  fi
  sleep 3
done
echo "La API no respondió con los medios de pago. Revisá el estado de $proceso."
exit 1
