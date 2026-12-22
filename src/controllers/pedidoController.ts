import { historial, insertarPago, sincronizar, medios } from '../services/cuentas';
import { Request, Response } from 'express';
import { AppDataSource } from '../config/database';
import { Pedido } from '../entities/Pedido';
import { PedidoEstado } from '../entities/enums/PedidoEstado';

export const cambiarEstadoPedido = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { estado } = req.body;

        if (!Object.values(PedidoEstado).includes(estado)) {
            return res.status(400).json({ 
                message: 'Estado inválido', 
                estadosValidos: Object.values(PedidoEstado) 
            });
        }

        const pedidoRepository = AppDataSource.getRepository(Pedido);
        const pedido = await pedidoRepository.findOne({ where: { id: parseInt(id) } });

        if (!pedido) {
            return res.status(404).json({ message: 'Pedido no encontrado' });
        }

        await pedidoRepository.update(id, { estado });

        return res.status(200).json({ 
            message: 'Estado del pedido actualizado correctamente',
            pedido: { ...pedido, estado }
        });

    } catch (error) {
        console.error('Error al cambiar estado del pedido:', error);
        return res.status(500).json({ 
            message: 'Error al cambiar estado del pedido',
            error: error instanceof Error ? error.message : 'Error desconocido'
        });
    }
};

export const getPedidos = async (req: Request, res: Response) => {
    try {
        const pedidoRepository = AppDataSource.getRepository(Pedido);
        const pedidos = await pedidoRepository.find({
            relations: ['cliente'],
            order: {
                fecha_pedido: 'DESC'
            }
        });

        if (pedidos.length === 0) {
            return res.status(404).json({ message: 'No se encontraron pedidos' });
        }

        return res.status(200).json({
            success: true,
            data: pedidos
        });

    } catch (error) {
        console.error('Error al obtener pedidos:', error);
        return res.status(500).json({
            success: false,
            message: 'Error al obtener pedidos',
            error: error instanceof Error ? error.message : 'Error desconocido'
        });
    }
};

// Actualizar estado y fecha de entrega del pedido
export const actualizarEstadoYFechaEntrega = async (req: Request, res: Response) => {
    const presupuestoId = parseInt(req.params.presupuestoId);
    const { fechaEntrega, estado } = req.body;
    const queryRunner = AppDataSource.createQueryRunner();

    try {
        await queryRunner.connect();
        await queryRunner.startTransaction();

        console.log('Actualizando pedido con presupuesto_id:', presupuestoId);

        // Verificar que el pedido existe
        const pedido = await queryRunner.query(`
            SELECT * FROM pedido 
            WHERE presupuesto_id = ?`,
            [presupuestoId]
        );

        if (!pedido || pedido.length === 0) {
            return res.status(404).json({
                success: false,
                message: `No se encontró pedido con presupuesto ID ${presupuestoId}`
            });
        }

        // Actualizar el pedido - Corregido el nombre de la columna
        await queryRunner.query(`
            UPDATE pedido 
            SET 
                estado = ?,
                fecha_entrega = ?
            WHERE presupuesto_id = ?`,
            [estado, fechaEntrega, presupuestoId]
        );

        await queryRunner.commitTransaction();

        res.json({
            success: true,
            message: 'Pedido actualizado exitosamente',
            data: {
                presupuestoId,
                estado,
                fechaEntrega
            }
        });

    } catch (error) {
        await queryRunner.rollbackTransaction();
        console.error('Error al actualizar pedido:', error);
        res.status(500).json({
            success: false,
            message: 'Error al actualizar el pedido',
            error: error instanceof Error ? error.message : 'Error desconocido'
        });
    } finally {
        await queryRunner.release();
    }
}

// Obtener pedidos confirmados por mes
export const getPedidosConfirmadosPorMes = async (req: Request, res: Response) => {
    const queryRunner = AppDataSource.createQueryRunner();

    try {
        await queryRunner.connect();
        await queryRunner.startTransaction();

        const pedidosConfirmadosPorMes = await queryRunner.query(`
            SELECT 
                DATE_FORMAT(fecha_pedido, '%Y-%m') as mes,
                COUNT(*) as total_pedidos_confirmados,
                SUM(total) as suma_total_confirmados,
                COUNT(DISTINCT clienteid) as total_clientes_confirmados
            FROM pedido
            WHERE estado = 'Confirmado'
            AND fecha_pedido >= DATE_SUB(CURRENT_DATE, INTERVAL 12 MONTH)
            GROUP BY DATE_FORMAT(fecha_pedido, '%Y-%m')
            ORDER BY mes DESC
        `);

        await queryRunner.commitTransaction();

        res.json({
            success: true,
            data: pedidosConfirmadosPorMes.map((item: any) => ({
                mes: item.mes,
                total_pedidos_confirmados: Number(item.total_pedidos_confirmados),
                suma_total_confirmados: Number(item.suma_total_confirmados),
                total_clientes_confirmados: Number(item.total_clientes_confirmados)
            }))
        });

    } catch (error) {
        await queryRunner.rollbackTransaction();
        console.error("Error al obtener estadísticas de pedidos confirmados por mes:", error);
        res.status(500).json({
            success: false,
            error: "Error al obtener estadísticas de pedidos confirmados por mes",
            details: error instanceof Error ? error.message : 'Error desconocido'
        });
    } finally {
        await queryRunner.release();
    }
}
// Los importes de la solicitud se expresan en centavos. El historial usa pesos.
export const registrarPago = async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    const { importe, saldoEsperado, sinPagosPrevios } = req.body ?? {};
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(importe) || importe <= 0 ||
        !Number.isSafeInteger(saldoEsperado)) {
        return res.status(400).json({ message: 'Revisá el importe y el pedido.' });
    }

    try {
        const resultado = await AppDataSource.transaction(async manager => {
            const pedido = await manager.findOne(Pedido, {
                where: { id }, lock: { mode: 'pessimistic_write' }
            });
            if (!pedido) return { status: 404, message: 'Pedido no encontrado.' };
            if (pedido.estado === PedidoEstado.CANCELADO) {
                return { status: 409, message: 'El pedido está cancelado.' };
            }

            const datos = pedido.pedido_json;
            if (!datos || (datos.pagos == null && (sinPagosPrevios !== true ||
                datos.pagado != null || datos.saldo != null))) {
                return { status: 409, message: 'Verificá los pagos anteriores del pedido.' };
            }
            if (!medios.includes(req.body.metodo)) {
                return { status: 400, message: 'Seleccioná el medio de pago.' };
            }
            const pagos = await historial(manager,id);
            const total = Math.round(Number(pedido.total) * 100);
            if (!Number.isSafeInteger(total) || pagos.length !== (datos.pagos?.length ?? 0)) {
                return { status: 409, message: 'Revisá el historial de pagos.' };
            }
            const previo = pagos.reduce((s:number, p:any) => s + (p.anulacion ? 0 : Number(p.centavos)), 0);
            if (total - previo !== saldoEsperado) {
                return { status: 409, message: 'El saldo cambió. Revisá el historial antes de continuar.',
                    pedido_json: datos };
            }
            if (importe > total - previo) {
                return { status: 400, message: 'El pago supera el saldo pendiente.' };
            }
            await insertarPago(manager,id,pagos.length,{
                importe:importe/100, fecha:new Date().toISOString(), tipo:'Pago', metodo:req.body.metodo
            },res.locals.operador);
            const actualizado = await sincronizar(manager,pedido);
            return { status: 201, pedido_json: actualizado };
        });
        return res.status(resultado.status).json(resultado);
    } catch (error) {
        console.error('Error al registrar el pago', error);
        return res.status(500).json({ message: 'No se pudo verificar el pago. Revisá el historial.' });
    }
};
