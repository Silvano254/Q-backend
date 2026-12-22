import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { supabase } from '../shared/db.ts'
import { requireAuth } from '../shared/auth-guard.ts'
import { scopeQuery } from '../shared/tenant.ts'
import {
  errorResponse,
  successResponse,
  handleCORS,
  logRequest,
  logError,
  parseRequestJSON,
  sanitizeString,
} from '../shared/utils.ts'

// Canonical DB columns: id UUID, invoice_number UNIQUE, client_id UUID FK
// (nullable), client_name, grand_total NUMERIC, balance_remaining NUMERIC,
// status, items JSONB, notes, terms, due_date TIMESTAMPTZ.
// NOTE: subtotal/discountTotal/taxTotal are not canonical columns.
// Payment records live in the dedicated `payments` table (see payments fn).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function mapInvoice(row: any, paymentRows: any[] = []) {
  if (!row) return null
  const items = Array.isArray(row.items) ? row.items : []
  const itemTotals = items.reduce((totals: any, item: any) => {
    const quantity = Number(item?.quantity ?? item?.qty ?? 0) || 0
    const unitPrice = Number(item?.unitPrice ?? item?.unit_price ?? 0) || 0
    const discount = Number(item?.discount ?? 0) || 0
    const tax = Number(item?.tax ?? 0) || 0
    const base = quantity * unitPrice
    totals.subtotal += base
    totals.discountTotal += base * discount / 100
    totals.taxTotal += (base - base * discount / 100) * tax / 100
    return totals
  }, { subtotal: 0, discountTotal: 0, taxTotal: 0 })
  return {
    id: row.id,
    invoiceNumber: row.invoice_number || '',
    quoteId: undefined,
    quoteNumber: undefined,
    clientId: row.client_id || '',
    clientName: row.client_name || '',
    issueDate: row.issue_date || (row.created_at ? String(row.created_at).split('T')[0] : undefined),
    dueDate: row.due_date || undefined,
    items,
    subtotal: Number(row.subtotal ?? itemTotals.subtotal) || 0,
    discountTotal: Number(row.discountTotal ?? row.discount_total ?? itemTotals.discountTotal) || 0,
    taxTotal: Number(row.taxTotal ?? row.tax_total ?? itemTotals.taxTotal) || 0,
    grandTotal: Number(row.grand_total || 0),
    depositRequired: Boolean(row.deposit_required),
    depositAmount: Number(row.deposit_amount || 0),
    status: row.status || 'draft',
    payments: paymentRows.map((payment) => ({
      id: payment.id,
      paymentDate: payment.payment_date || undefined,
      paymentMethod: payment.payment_method || 'cash',
      referenceNumber: payment.reference || '',
      amountPaid: Number(payment.amount_paid || 0),
      notes: payment.notes || '',
    })),
    balanceRemaining: Number(row.balance_remaining ?? row.grand_total ?? 0),
    notes: row.notes || '',
    terms: row.terms || '',
  }
}

serve(async (req) => {
  const corsResponse = handleCORS(req)
  if (corsResponse) return corsResponse

  try {
    // AWAIT is mandatory — requireAuth is async; an unawaited call would
    // always be truthy and bypass authentication entirely.
    const auth = await requireAuth(req)
    if (!auth) {
      return errorResponse('Authentication required', 401)
    }

    if (req.method === 'GET') {
      return handleGetInvoices(auth)
    } else if (req.method === 'POST') {
      return handleCreateInvoice(req, auth)
    } else if (req.method === 'PUT') {
      return handleUpdateInvoice(req, auth)
    } else if (req.method === 'DELETE') {
      return handleDeleteInvoice(req, auth)
    } else {
      return errorResponse('Method not allowed', 405)
    }
  } catch (error) {
    logError('invoices', error)
    return errorResponse('Operation failed', 500)
  }
})

async function handleGetInvoices(auth: any) {
  logRequest('invoices', 'GET', 'list')

  const { data, error } = await scopeQuery(supabase
    .from('invoices')
    .select('*'), auth)
    .order('created_at', { ascending: false })

  if (error) {
    logError('invoices-get', error)
    return errorResponse(`Failed to fetch invoices: ${error.message}`, 500)
  }

  const invoices = data || []
  if (invoices.length === 0) return successResponse([])

  const { data: paymentRows, error: paymentError } = await scopeQuery(supabase
    .from('payments')
    .select('*'), auth)
    .in('invoice_id', invoices.map((invoice: any) => invoice.id))
    .order('payment_date', { ascending: false })

  if (paymentError) {
    logError('invoices-payments-get', paymentError)
    return errorResponse(`Failed to fetch invoice payments: ${paymentError.message}`, 500)
  }

  const paymentsByInvoice = new Map<string, any[]>()
  for (const payment of paymentRows || []) {
    const invoicePayments = paymentsByInvoice.get(String(payment.invoice_id)) || []
    invoicePayments.push(payment)
    paymentsByInvoice.set(String(payment.invoice_id), invoicePayments)
  }

  return successResponse(invoices.map((invoice: any) =>
    mapInvoice(invoice, paymentsByInvoice.get(String(invoice.id)) || [])
  ))
}

async function handleCreateInvoice(req: Request, auth: any) {
  logRequest('invoices', 'POST', 'create')

  const body = await parseRequestJSON<any>(req)
  if (!body) {
    return errorResponse('Invalid request body', 400)
  }

  const clientName = sanitizeString(String(body.clientName ?? body.client_name ?? '')).slice(0, 200)
  if (!clientName) {
    return errorResponse('Client information is required', 400)
  }

  const rawClientId = String(body.clientId ?? body.client_id ?? '')
  // Only persist client_id when it is a real UUID FK; placeholder ids
  // ('client_gen', legacy text ids) must not violate the foreign key.
  const clientId = UUID_RE.test(rawClientId) ? rawClientId : null

  if (clientId) {
    const { data: client, error: clientError } = await scopeQuery(
      supabase.from('clients').select('id').eq('id', clientId),
      auth,
    ).maybeSingle()
    if (clientError || !client) return errorResponse('Client was not found in your account', 400)
  }

  const grandTotal = Number(body.grandTotal ?? body.grand_total ?? 0) || 0
  const depositRequired = Boolean(body.depositRequired)
  const depositAmount = Number(body.depositAmount ?? 0)
  if (!Number.isFinite(depositAmount) || depositAmount < 0 || (depositRequired && (depositAmount <= 0 || depositAmount > grandTotal))) {
    return errorResponse('Deposit must be greater than zero and no more than the invoice total', 400)
  }
  const parsedIssueDate = body.issueDate ? new Date(String(body.issueDate)) : new Date()
  if (Number.isNaN(parsedIssueDate.getTime())) return errorResponse('Issue date is invalid', 400)
  const parsedDueDate = body.dueDate ? new Date(String(body.dueDate)) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  if (Number.isNaN(parsedDueDate.getTime())) return errorResponse('Due date is invalid', 400)
  const incomingPayments = Array.isArray(body.payments) ? body.payments : []
  const totalPaid = incomingPayments.reduce((s: number, p: any) => s + (Number(p?.amountPaid) || 0), 0)
  const balanceRemaining = Math.max(0, grandTotal - totalPaid)

  let status = ['draft', 'pending', 'partially_paid', 'paid', 'overdue', 'cancelled'].includes(body.status)
    ? body.status
    : 'pending'
  if (status !== 'cancelled' && status !== 'draft') {
    if (balanceRemaining <= 0 && grandTotal > 0 && incomingPayments.length > 0) {
      status = 'paid'
    } else if (totalPaid > 0) {
      status = 'partially_paid'
    }
  }

  // No explicit id — let gen_random_uuid() generate the UUID primary key.
  const invoiceData: Record<string, any> = {
    owner_id: auth.id,
    invoice_number: sanitizeString(String(body.invoiceNumber ?? '')).slice(0, 50) || `INV-${Date.now()}`,
    client_id: clientId,
    client_name: clientName,
    issue_date: parsedIssueDate.toISOString(),
    grand_total: grandTotal,
    deposit_required: depositRequired,
    deposit_amount: depositRequired ? depositAmount : 0,
    balance_remaining: balanceRemaining,
    status,
    items: Array.isArray(body.items) ? body.items : [],
    notes: sanitizeString(String(body.notes ?? '')).slice(0, 2000),
    terms: sanitizeString(String(body.terms ?? '')).slice(0, 4000),
    due_date: parsedDueDate.toISOString(),
  }

  const { data, error } = await supabase
    .from('invoices')
    .insert([invoiceData])
    .select()
    .single()

  if (error) {
    logError('invoices-create', error)
    return errorResponse(`Failed to create invoice: ${error.message}`, 500)
  }

  // Persist any initial payment records into the canonical payments table
  if (incomingPayments.length > 0 && data?.id) {
    const paymentRows = incomingPayments
      .filter((p: any) => Number(p?.amountPaid) > 0)
      .map((p: any) => ({
        owner_id: auth.id,
        invoice_id: data.id,
        invoice_number: data.invoice_number,
        client_name: data.client_name,
        amount_paid: Number(p.amountPaid),
        payment_method: String(p.paymentMethod || p.payment_method || 'cash'),
        reference: sanitizeString(String(p.referenceNumber || p.referenceNumber || '')).slice(0, 100),
        notes: sanitizeString(String(p.notes || '')).slice(0, 1000),
        payment_date: p.paymentDate ? new Date(p.paymentDate).toISOString() : new Date().toISOString(),
      }))
    if (paymentRows.length > 0) {
      await supabase.from('payments').insert(paymentRows)
    }
  }

  return successResponse(mapInvoice(data), 'Invoice created successfully')
}

async function handleUpdateInvoice(req: Request, auth: any) {
  logRequest('invoices', 'PUT', 'update')

  const url = new URL(req.url)
  const queryId = url.searchParams.get('id')
  const body = await parseRequestJSON<any>(req)
  const invoiceId = body?.id || queryId

  if (!invoiceId) {
    return errorResponse('Invoice ID is required', 400)
  }

  const updateData: any = {}
  const allowedStatuses = ['draft', 'pending', 'partially_paid', 'paid', 'overdue', 'cancelled']
  const requestedStatus = allowedStatuses.includes(body?.status) ? body.status : undefined
  if (body?.clientId !== undefined || body?.clientName !== undefined) {
    const clientName = sanitizeString(String(body.clientName ?? '')).slice(0, 200)
    if (!clientName) return errorResponse('Client information is required', 400)
    const rawClientId = String(body.clientId ?? '')
    const clientId = UUID_RE.test(rawClientId) ? rawClientId : null
    if (clientId) {
      const { data: client, error: clientError } = await scopeQuery(
        supabase.from('clients').select('id').eq('id', clientId), auth,
      ).maybeSingle()
      if (clientError || !client) return errorResponse('Client was not found in your account', 400)
    }
    updateData.client_id = clientId
    updateData.client_name = clientName
  }
  if (body?.issueDate !== undefined) {
    const parsedIssueDate = body.issueDate ? new Date(String(body.issueDate)) : null
    if (parsedIssueDate && Number.isNaN(parsedIssueDate.getTime())) return errorResponse('Issue date is invalid', 400)
    updateData.issue_date = parsedIssueDate?.toISOString() ?? null
  }
  if (body?.dueDate !== undefined) {
    const parsedDueDate = body.dueDate ? new Date(String(body.dueDate)) : null
    if (parsedDueDate && Number.isNaN(parsedDueDate.getTime())) return errorResponse('Due date is invalid', 400)
    updateData.due_date = parsedDueDate?.toISOString() ?? null
  }
  if (body?.items !== undefined) {
    if (!Array.isArray(body.items)) return errorResponse('Invoice items must be a list', 400)
    updateData.items = body.items
  }
  if (body?.notes !== undefined) updateData.notes = sanitizeString(String(body.notes)).slice(0, 2000)
  if (body?.terms !== undefined) updateData.terms = sanitizeString(String(body.terms)).slice(0, 4000)
  if (body?.grandTotal !== undefined) {
    const grandTotal = Number(body.grandTotal)
    if (!Number.isFinite(grandTotal) || grandTotal < 0) return errorResponse('Invoice total must be a non-negative number', 400)
    updateData.grand_total = grandTotal
  }
  if (body?.depositRequired !== undefined) updateData.deposit_required = Boolean(body.depositRequired)
  if (body?.depositAmount !== undefined) {
    const depositAmount = Number(body.depositAmount)
    if (!Number.isFinite(depositAmount) || depositAmount < 0) return errorResponse('Deposit amount must be a non-negative number', 400)
    updateData.deposit_amount = depositAmount
  }
  updateData.updated_at = new Date().toISOString()

  // Recompute balance from the authoritative payments table
  const { data: pays } = await scopeQuery(supabase
    .from('payments')
    .select('amount_paid'), auth)
    .eq('invoice_id', invoiceId)
  const paidSum = (pays || []).reduce((s: number, p: any) => s + (Number(p.amount_paid) || 0), 0)

  if (updateData.grand_total === undefined) {
    const { data: existing } = await scopeQuery(supabase
      .from('invoices')
      .select('grand_total'), auth)
      .eq('id', invoiceId)
      .single()
    updateData.grand_total = Number(existing?.grand_total || 0)
  }
  updateData.balance_remaining = Math.max(0, Number(updateData.grand_total) - paidSum)

  if (paidSum > 0) {
    updateData.status = updateData.balance_remaining <= 0 && Number(updateData.grand_total) > 0
      ? 'paid'
      : 'partially_paid'
  } else if (requestedStatus) {
    updateData.status = requestedStatus
  }

  const { data, error } = await scopeQuery(supabase
    .from('invoices')
    .update(updateData), auth)
    .eq('id', invoiceId)
    .select()
    .single()

  if (error) {
    logError('invoices-update', error)
    return errorResponse(`Failed to update invoice: ${error.message}`, 500)
  }

  return successResponse(mapInvoice(data), 'Invoice updated successfully')
}

async function handleDeleteInvoice(req: Request, auth: any) {
  logRequest('invoices', 'DELETE', 'delete')

  const url = new URL(req.url)
  const queryId = url.searchParams.get('id')
  const body = await parseRequestJSON<{ id?: string }>(req)
  const invoiceId = body?.id || queryId

  if (!invoiceId) {
    return errorResponse('Invoice ID is required', 400)
  }

  // payments rows cascade via FK ON DELETE CASCADE
  const { error } = await scopeQuery(supabase
    .from('invoices')
    .delete()
    .eq('id', invoiceId), auth)

  if (error) {
    logError('invoices-delete', error)
    return errorResponse(`Failed to delete invoice: ${error.message}`, 500)
  }

  return successResponse({ success: true }, 'Invoice deleted successfully')
}