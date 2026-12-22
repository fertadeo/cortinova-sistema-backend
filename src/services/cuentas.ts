import { createHash } from 'node:crypto';
import { RequestHandler } from 'express';
import { EntityManager } from 'typeorm';
import { AppDataSource as db } from '../config/database';
import { Pedido } from '../entities/Pedido';
import { RevisionInvalida } from './revisionPedido';

export const medios = ['Efectivo', 'Transferencia', 'Tarjeta'];
const huella = (token: string) => createHash('sha256').update(token).digest('hex');

export async function abrirSesion(token: string, usuario: number) {
  await db.query('DELETE FROM sesiones_caja WHERE vence <= UTC_TIMESTAMP()');
  await db.query('INSERT INTO sesiones_caja VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 24 HOUR)',
    [huella(token), usuario]);
}

// Solo se aceptan sesiones emitidas por el login y vigentes en el servidor.
export const verificarCaja: RequestHandler = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.match(/^Bearer (.+)$/)?.[1];
    const [usuario] = token ? await db.query(`SELECT u.id, u.email FROM sesiones_caja s
      JOIN user u ON u.id=s.usuario WHERE s.huella=? AND s.vence>UTC_TIMESTAMP()`, [huella(token)]) : [];
    if (!usuario) return res.status(401).json({message:'Volvé a iniciar sesión para operar en Cuentas corrientes.'});
    res.locals.operador = usuario;
    res.set('Cache-Control', 'no-store');
    next();
  } catch (e) { next(e); }
};

type Operador = {id: number; email: string};
type Movimiento = {importe:number; fecha:string; tipo?:string; metodo?:string};

export async function insertarPago(m: EntityManager, id: number, posicion: number,
  pago: Movimiento, operador?: Operador) {
  if (operador && !medios.includes(pago.metodo ?? '')) throw new RevisionInvalida('Seleccioná el medio de pago.');
  const importe = Math.round(pago.importe * 100);
  if (!Number.isSafeInteger(importe) || importe <= 0 || !Number.isFinite(Date.parse(pago.fecha))) {
    throw new RevisionInvalida('Importe o fecha inválida.');
  }
  await m.query(`INSERT INTO pagos_pedido
    (pedido_id,posicion,centavos,fecha,tipo,metodo,usuario_id,recibido_por)
    VALUES (?,?,?,?,?,?,?,?)`, [id, posicion, importe, new Date(pago.fecha).toISOString(),
    pago.tipo || 'Entrega', pago.metodo || 'Sin registrar', operador?.id ?? null, operador?.email ?? null]);
}

export async function prepararCuentas() {
  await db.query(`CREATE TABLE IF NOT EXISTS sesiones_caja (
    huella CHAR(64) PRIMARY KEY, usuario INT NOT NULL, vence DATETIME NOT NULL, INDEX(vence)
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS pagos_pedido (
    id INT AUTO_INCREMENT PRIMARY KEY, pedido_id INT NOT NULL, posicion INT NOT NULL,
    centavos BIGINT NOT NULL, fecha CHAR(24) NOT NULL, tipo VARCHAR(32) NOT NULL,
    metodo VARCHAR(40) NOT NULL, usuario_id INT, recibido_por VARCHAR(255),
    anulacion CHAR(24), anulado_id INT, anulado_por VARCHAR(255), motivo VARCHAR(250),
    UNIQUE KEY orden_pago(pedido_id,posicion), INDEX(fecha)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  // Cada posición del historial se importa una sola vez, incluso con varios procesos PM2.
  const pendientes = await db.query(`SELECT id FROM pedido p WHERE
    JSON_LENGTH(p.pedido_json,'$.pagos') > (SELECT COUNT(*) FROM pagos_pedido WHERE pedido_id=p.id)`);
  for (const {id} of pendientes) {
    await db.transaction(async m => {
      const p = await m.findOneOrFail(Pedido,{where:{id},lock:{mode:'pessimistic_write'}});
      const [{n}] = await m.query('SELECT COUNT(*) n FROM pagos_pedido WHERE pedido_id=?',[id]);
      const pagos = p.pedido_json.pagos;
      for (let i=Number(n); i<pagos.length; i++) await insertarPago(m,id,i,pagos[i]);
    });
  }
}

export async function historial(m: EntityManager, id:number) {
  return m.query(`SELECT id,centavos,fecha,tipo,metodo,anulacion FROM pagos_pedido
    WHERE pedido_id=? ORDER BY posicion`,[id]);
}

// El JSON es una proyección para los clientes anteriores. La tabla conserva la auditoría.
export async function sincronizar(m: EntityManager, p: Pedido) {
  const filas = await historial(m,p.id);
  let cobrado = 0;
  const pagos = filas.map(({centavos,...pago}: any) => {
    if (!pago.anulacion) cobrado += Number(centavos);
    return {...pago,importe:Number(centavos)/100};
  });
  const datos = {...p.pedido_json,pagos,pagado:cobrado/100,saldo:(Math.round(p.total*100)-cobrado)/100};
  await m.update(Pedido,p.id,{pedido_json:datos});
  return datos;
}

export const anularPago: RequestHandler = async (req,res,next) => {
  const motivo = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
  const id = Number(req.params.id);
  const pago = Number(req.params.pago);
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(pago) || !motivo || motivo.length>250)
    return res.status(400).json({message:'Indicá el motivo de la anulación (hasta 250 caracteres).'});
  try {
    const datos = await db.transaction(async m => {
      const p = await m.findOne(Pedido,{where:{id},lock:{mode:'pessimistic_write'}});
      if (!p) return null;
      const op = res.locals.operador;
      const cambio = await m.query(`UPDATE pagos_pedido SET anulacion=?, anulado_id=?, anulado_por=?, motivo=?
        WHERE pedido_id=? AND id=? AND anulacion IS NULL`,[new Date().toISOString(),op.id,op.email,motivo,id,pago]);
      if (!cambio.affectedRows) return null;
      return sincronizar(m,p);
    });
    if (!datos) return res.status(409).json({message:'El pago no existe o ya fue anulado.'});
    res.json({pedido_json:datos});
  } catch(e) { next(e); }
};

export const cuentas: RequestHandler = async (_req,res,next) => {
  try {
    const resultado = await db.transaction('REPEATABLE READ',async m => {
      const pedidos = await m.query(`SELECT p.id,p.clienteid, c.nombre cliente, p.estado,
        ROUND(p.total*100) total, JSON_TYPE(JSON_EXTRACT(p.pedido_json,'$.pagos'))='ARRAY' verificado,
        JSON_UNQUOTE(JSON_EXTRACT(p.pedido_json,'$.numeroPresupuesto')) numero
        FROM pedido p JOIN clientes c ON c.id=p.clienteid ORDER BY p.id DESC`);
      const pagos = await m.query('SELECT * FROM pagos_pedido ORDER BY fecha DESC,id DESC');
      const sumas = new Map<number,number>();
      for (const pago of pagos) {
        pago.centavos=Number(pago.centavos);
        if (!pago.anulacion) sumas.set(pago.pedido_id,(sumas.get(pago.pedido_id)||0)+pago.centavos);
      }
      for (const p of pedidos) {
        p.total=Number(p.total);
        p.pagado=sumas.get(p.id)||0;
        p.saldo=p.verificado || sumas.has(p.id) ? p.total-p.pagado : null;
      }
      return {pedidos,pagos};
    });
    res.json(resultado);
  } catch(e) { next(e); }
};
