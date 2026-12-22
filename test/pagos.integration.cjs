// CORTINOVA_TEST_SOCKET=/ruta/local/db.sock node -r ts-node/register --test test/pagos.integration.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const express = require('express');
const socketPath = process.env.CORTINOVA_TEST_SOCKET;

test('conversión, cobros simultáneos, saldo y pedidos anteriores', { skip: !socketPath }, async t => {
  const database = 'test_cortinova_' + Date.now();
  const user = require('node:os').userInfo().username;
  const conn = await mysql.createConnection({ socketPath, user });
  await conn.query('CREATE DATABASE ' + database);
  t.after(async () => {
    await conn.query('DROP DATABASE ' + database);
    await conn.end();
  });
  const config = require('../src/config/database');
  const db = config.AppDataSource = new (require('typeorm').DataSource)({ ...config.AppDataSource.options, database, username: user, password: '', host: 'localhost', extra: { socketPath } });
  await db.initialize();
  t.after(() => db.destroy());
  await db.query(`CREATE TABLE presupuestos (
    id INT PRIMARY KEY, numero_presupuesto VARCHAR(30), cliente_id INT, fecha DATETIME,
    total DECIMAL(10,2), estado VARCHAR(40), created_at DATETIME, presupuesto_json JSON,
    incluirMotorizacion BOOLEAN, precioMotorizacion DECIMAL(10,2), subtotal DECIMAL(10,2),
    descuento DECIMAL(10,2)) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE pedido (
    id INT AUTO_INCREMENT PRIMARY KEY, clienteid INT, fecha_pedido DATETIME, fecha_entrega DATETIME,
    pedido_json JSON, presupuesto_id INT, total DECIMAL(10,2), estado VARCHAR(40)) ENGINE=InnoDB`);
  const originales = [{ nombre: 'A', cantidad: 2, precioUnitario: 50, detalles: {} }];
  await db.query("INSERT INTO presupuestos (id,numero_presupuesto,cliente_id,total,presupuesto_json) VALUES (1,'P1',1,100,?)",
    [JSON.stringify({ productos: originales })]);
  const caja = require('../src/services/cuentas');
  await db.query('CREATE TABLE user (id INT PRIMARY KEY,email TEXT)');
  await db.query("INSERT INTO user VALUES (3,'caja@example.org')");
  await caja.prepararCuentas();
  await caja.abrirSesion('sesion-local',3);
  const app = express();
  app.use(express.json());
  app.use('/pedidos', require('../src/routes/pedidoRoutes').default);
  // El servicio SSE inicia una limpieza periódica al cargar las rutas.
  const intervalo = global.setInterval;
  const temporizador = t.mock.method(global, 'setInterval', (...args) => intervalo(...args).unref());
  app.use('/presupuestos', require('../src/routes/presupuestoRoutes').default);
  temporizador.mock.restore();
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(() => server.close());
  async function post(path, body) {
    const r = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization:'Bearer sesion-local' }, body: JSON.stringify(body)
    });
    return { status: r.status, data: await r.json() };
  }
  const convertir = () => post('/presupuestos/1/convertir-a-pedido', { originales, aprobado: true, totalOriginal: 10000,
    lineas: [{ cantidad: 1, detalle: '' }], descuento: 0, total: 5000, entregas: [101], metodos:['Efectivo'] });
  assert.deepEqual((await Promise.all([convertir(), convertir()])).map(r => r.status).sort(), [201,409]);
  const pago = (importe, saldoEsperado) => post('/pedidos/1/pagos', { importe, saldoEsperado, metodo:'Tarjeta' });
  assert.equal((await pago(-1,4899)).status,400);
  assert.equal((await pago(4900,4899)).status,400);
  const cobros = await Promise.all([pago(100,4899), pago(100,4899)]);
  assert.deepEqual(cobros.map(r => r.status).sort(), [201,409]);
  assert.equal((await pago(4799,4799)).status,201);
  const [fila] = await db.query('SELECT pedido_json FROM pedido WHERE id=1');
  const datos = JSON.parse(fila.pedido_json);
  assert.deepEqual(datos.pagos.map(p => p.importe), [1.01,1,47.99]);
  assert.equal(datos.saldo,0);
  assert.equal(datos.pagado,50);
  assert.equal((await pago(1,0)).status,400);
  await db.query("INSERT INTO pedido (id,total,pedido_json,estado) VALUES (2,10,'{}','Confirmado')");
  const previo = { metodo:'Transferencia', importe: 500, saldoEsperado: 1000 };
  assert.equal((await post('/pedidos/2/pagos', previo)).status,409);
  assert.equal((await post('/pedidos/2/pagos', { ...previo, sinPagosPrevios: true })).status,201);
  await db.query("UPDATE pedido SET estado='Cancelado' WHERE id=2");
  assert.equal((await post('/pedidos/2/pagos', { importe: 500, saldoEsperado: 500 })).status,409);

  await t.test('paginación por presupuesto con artículos completos y estado de pedido', async () => {
    await db.query('CREATE TABLE clientes (id INT PRIMARY KEY, nombre TEXT, telefono TEXT, email TEXT)');
    await db.query('INSERT INTO clientes (id) VALUES (1)');
    await db.query(`CREATE TABLE presupuesto_items (id INT PRIMARY KEY, presupuesto_id INT,
      nombre TEXT, descripcion TEXT, cantidad INT, precio_unitario DECIMAL(10,2),
      subtotal DECIMAL(10,2), detalles JSON)`);
    for (let i = 1; i <= 7; i++) {
      await db.query('INSERT INTO presupuesto_items (id,presupuesto_id) VALUES (?,1)', [i]);
      await db.query('INSERT INTO presupuestos (id,cliente_id,presupuesto_json) VALUES (?,1,?)',
        [i + 1, JSON.stringify({ productos: originales })]);
    }
    async function listar(query) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/presupuestos' + query);
      assert.equal(response.status, 200);
      return response.json();
    }
    const primera = await listar('?pageSize=5&offset=0');
    assert.equal(primera.totalCount, 8);
    assert.deepEqual(primera.data.map(p => p.id), [1,2,3,4,5]);
    assert.equal(primera.data[0].estado, 'Confirmado');
    assert.equal(primera.data[0].items.length, 7);
    assert.equal(primera.data[1].items.length, 0);
    const segunda = await listar('?pageSize=5&offset=5');
    assert.deepEqual(segunda.data.map(p => p.id), [6,7,8]);
    assert.deepEqual((await listar('?limit=1')).data[0].items, primera.data[0].items);
    assert.equal((await listar('')).data.length, 8);
    assert.deepEqual((await listar('?pageSize=5&offset=10')).data, []);
  });

  await t.test('migración repetible, sesión, anulación única y saldo',async()=>{
    const url='http://127.0.0.1:'+server.address().port+'/pedidos/cuentas';
    assert.equal((await fetch(url)).status,401);
    await db.query('UPDATE pedido SET clienteid=1 WHERE id=2');
    await db.query('INSERT INTO pedido (id,clienteid,total,pedido_json) VALUES(3,1,25,?)',
      [JSON.stringify({pagos:[{importe:5,fecha:new Date().toISOString()}]})]);
    await caja.prepararCuentas();
    await caja.prepararCuentas();
    const informe=async()=> (await fetch(url,{headers:{Authorization:'Bearer sesion-local'}})).json();
    const inicial=await informe();
    assert.equal(inicial.pagos.length,5);
    assert.equal(inicial.pedidos.find(p=>p.id===3).saldo,2000);
    const pago=inicial.pagos.find(p=>p.metodo==='Efectivo');
    assert.equal(pago.recibido_por,'caja@example.org');
    const ruta='/pedidos/1/pagos/'+pago.id+'/anular';
    assert.equal((await post(ruta,{})).status,400);
    const anular=()=>post(ruta,{motivo:'Duplicado'});
    assert.deepEqual((await Promise.all([anular(),anular()])).map(r=>r.status).sort(),[200,409]);
    const final=await informe();
    assert.equal(final.pedidos.find(p=>p.id===1).saldo,101);
    assert.equal(final.pagos.find(p=>p.id===pago.id).anulado_id,3);
    assert.equal((await post('/pedidos/1/pagos',{importe:101,saldoEsperado:101,metodo:'Otro'})).status,400);
    assert.equal((await post('/pedidos/1/pagos',{importe:101,saldoEsperado:101,metodo:'Transferencia'})).status,201);
  });
});
