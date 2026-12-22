import { isDeepStrictEqual } from 'node:util';

export class RevisionInvalida extends Error {}

function validar(condicion: boolean, mensaje: string) {
  if (!condicion) throw new RevisionInvalida(mensaje);
}

const limite = 9999999999; // DECIMAL(10,2) en centavos

export function revisarPedido(original: any, revision: any, totalOriginal: number) {
  validar(revision?.aprobado === true, 'Falta confirmar la aprobación del cliente.');
  validar(Array.isArray(original?.productos) &&
    isDeepStrictEqual(original.productos, revision.originales) &&
    revision.totalOriginal === Math.round(Number(totalOriginal) * 100),
    'El presupuesto cambió. Actualizá la página y revisalo nuevamente.');

  const { lineas, descuento, entregas } = revision;
  validar(Array.isArray(lineas) && lineas.length === original.productos.length,
    'Selección de productos inválida.');
  let subtotal = 0;
  const productos = [];
  for (const [i, linea] of lineas.entries()) {
    if (linea === null) continue;
    validar(typeof linea === 'object', 'Producto inválido.');
    const { cantidad, detalle } = linea;
    validar(Number.isSafeInteger(cantidad) && cantidad > 0 &&
      typeof detalle === 'string' && detalle.length <= 2000, 'Revisá la cantidad y las observaciones.');
    const producto = original.productos[i];
    const importe = Math.round(Number(producto.precioUnitario) * cantidad * 100);
    validar(Number.isSafeInteger(importe) && importe >= 0, 'Precio inválido.');
    subtotal += importe;
    productos.push({ ...producto, cantidad, subtotal: importe / 100, detalle,
      detalles: { ...producto.detalles, detalle } });
  }
  validar(productos.length > 0 && subtotal <= limite, 'Revisá los productos seleccionados.');
  // Un redondeo al millar puede haber elevado el total presupuestado.
  const base = original.productos.reduce((s: number, p: any) =>
    s + Math.round(p.precioUnitario * p.cantidad * 100), 0);
  const proporcional = base ? Math.round(subtotal * (base - revision.totalOriginal) / base) : 0;
  validar(descuento >= 0 || descuento === proporcional, 'Descuento negativo inválido.');
  const total = subtotal - descuento;
  validar(Number.isSafeInteger(descuento) && total >= 0 && total <= limite &&
    total === revision.total, 'Revisá el descuento y el total.');
  validar(Array.isArray(entregas) && entregas.every((n: number) => Number.isSafeInteger(n) && n > 0),
    'Ingresá importes positivos.');
  const pagado = entregas.reduce((s: number, n: number) => s + n, 0);
  validar(pagado <= total, 'Las entregas superan el total del pedido.');
  const fecha = new Date().toISOString();
  return { ...original, productos, subtotal: subtotal / 100, descuento: descuento / 100,
    applyDiscount: descuento > 0, total: total / 100, aprobadoEn: fecha,
    pagos: entregas.map((importe: number) => ({ importe: importe / 100, fecha })),
    pagado: pagado / 100, saldo: (total - pagado) / 100 };
}
