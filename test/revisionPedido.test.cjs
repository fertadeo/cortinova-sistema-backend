// node --require ts-node/register --test test/revisionPedido.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { revisarPedido, RevisionInvalida } = require('../src/services/revisionPedido');

const originales = [
  { nombre: 'A', precioUnitario: 10.25, cantidad: 2, detalles: { sistema: 'Roller' } },
  { nombre: 'B', precioUnitario: 5, cantidad: 1 }
];
const linea = { cantidad: 1, detalle: 'Cambio de color' };
const datos = { originales, aprobado: true, totalOriginal: 2295, lineas: [linea, null],
  descuento: 103, total: 922, entregas: [300, 122] };
const revisar = cambios => revisarPedido({ productos: originales }, { ...datos, ...cambios }, 22.95);

test('aprobación parcial, observaciones y entregas sin alterar el original', () => {
  const pedido = revisar({});
  assert.equal(pedido.productos.length, 1);
  assert.equal(pedido.productos[0].subtotal, 10.25);
  assert.deepEqual(pedido.productos[0].detalles, { sistema: 'Roller', detalle: linea.detalle });
  assert.deepEqual(pedido.pagos.map(p => p.importe), [3, 1.22]);
  assert.equal(pedido.pagado, 4.22);
  assert.equal(pedido.saldo, 5);
  assert.equal(originales[0].cantidad, 2);
  assert.equal(originales[0].detalles.detalle, undefined);
});
test('sin entrega, pago completo y presupuesto completo', () => {
  assert.equal(revisar({ entregas: [] }).saldo, 9.22);
  assert.equal(revisar({ entregas: [922] }).saldo, 0);
  assert.equal(revisar({ lineas: [{ ...linea, cantidad: 2 }, linea], descuento: 255, total: 2295 }).total, 22.95);
});
test('rechaza datos inválidos, obsoletos o sin aprobación', () => {
  for (const cambio of [{ aprobado: false }, { originales: [] }, { totalOriginal: 1 },
    { lineas: [null, null] }, { lineas: [{ ...linea, cantidad: 0 }, null] },
    { descuento: -1, total: 1026 }, { total: 923 }, { entregas: [923] },
    { entregas: [0] }, { entregas: [-1] }, { entregas: [2.01] }]) {
    assert.throws(() => revisar(cambio), RevisionInvalida);
  }
});
