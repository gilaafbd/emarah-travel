// What an invoice shows, and in which order. Saved for the whole agency under Configuration.
export const SECTIONS: [string, string][] = [['parties', 'Client and invoice details'], ['fare', 'Fare details'], ['passport', 'Passenger details'], ['flight', 'Flight details'], ['payments', 'Payments'], ['staff', 'Staff details'], ['summary', 'Summary'], ['notes', 'Terms and notes'], ['signs', 'Signatures']]
export const invoiceDefaults = { sections: SECTIONS.map(([key]) => ({ key, on: key !== 'staff' })), show_qr: true, show_words: true, show_tax: false, watermark: true, paid_stamp: true, due_stamp: true, auto_signature: false, customer_label: 'Customer signature', authority_label: 'Authorised signature', footer_note: '', signature_file_id: null as number | null, watermark_file_id: null as number | null, language: 'en' }
export const invoiceSettings = (s: any) => {
  const v = { ...invoiceDefaults, ...Object.fromEntries(Object.entries(s ?? {}).filter(([k, x]) => x !== undefined && !(['customer_label', 'authority_label'].includes(k) && !x))) } as typeof invoiceDefaults
  const known = (v.sections ?? []).filter(x => SECTIONS.some(y => y[0] === x.key))
  return { ...v, sections: [...known, ...invoiceDefaults.sections.filter(x => !known.some(y => y.key === x.key))] }
}
