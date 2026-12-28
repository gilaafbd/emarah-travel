export const PERMISSIONS: Record<string, string> = {
  'dashboard.view': 'Dashboard',
  'sales.view': 'Quick Sales: view', 'sales.create': 'Quick Sales: add', 'sales.edit': 'Quick Sales: edit', 'sales.delete': 'Quick Sales: delete',
  'gds.view': 'GDS Hub: view', 'gds.manage': 'GDS Hub: import and confirm',
  'cashbook.view': 'Cashbook: view', 'cashbook.create': 'Cashbook: add entries', 'cashbook.edit': 'Cashbook: edit entries', 'cashbook.delete': 'Cashbook: delete entries',
  'recon.view': 'Reconciliation: view', 'recon.manage': 'Reconciliation: upload',
  'clients.view': 'Clients: view', 'clients.manage': 'Clients: add and edit', 'clients.delete': 'Clients: delete',
  'adjust.view': 'Bill Adjustment: view', 'adjust.manage': 'Bill Adjustment: add and delete',
  'transfer.view': 'Balance Transfer: view', 'transfer.manage': 'Balance Transfer: add and delete',
  'verify.view': 'Verification: view', 'verify.manage': 'Verification: approve and reject',
  'memo.view': 'ADM / ACM: view', 'memo.manage': 'ADM / ACM: add and change',
  'reports.view': 'Reports', 'due.view': 'Due Collection: view', 'due.collect': 'Due Collection: collect payment',
  'targets.view': 'Sales targets: view', 'targets.manage': 'Sales targets: add and change',
  'plv.view': 'PLV: view', 'plv.manage': 'PLV: add and change',
  'audit.view': 'Audit History', 'config.manage': 'Configuration',
  'masters.manage': 'Vendors, airlines, accounts, heads and lists', 'users.manage': 'Users, roles and branches',
}
const all = Object.keys(PERMISSIONS)
const pick = (...p: string[]) => all.filter(k => p.some(x => k === x || (x.endsWith('.*') && k.startsWith(x.slice(0, -1)))))

export const DEFAULT_ROLES = [
  { name: 'Super Admin', permissions: ['*'], all_branches: true, is_system: true },
  { name: 'Accountant', all_branches: true, is_system: false,
    permissions: all.filter(k => !['users.manage', 'sales.delete', 'clients.delete'].includes(k)) },
  { name: 'Branch Manager', all_branches: false, is_system: false,
    permissions: all.filter(k => !['users.manage', 'config.manage', 'masters.manage', 'plv.manage', 'targets.manage'].includes(k)) },
  { name: 'Ticketing & Cashbook', all_branches: false, is_system: false,
    permissions: pick('dashboard.*', 'sales.view', 'sales.create', 'sales.edit', 'gds.*', 'cashbook.view', 'cashbook.create',
      'clients.view', 'clients.manage', 'transfer.view', 'transfer.manage', 'due.*', 'reports.*', 'targets.view', 'recon.view') },
  { name: 'Viewer', all_branches: false, is_system: false, permissions: all.filter(k => k.endsWith('.view') && k !== 'audit.view') },
]
