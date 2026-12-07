export const assets = [
  { symbol: 'FLUX', name: 'Flux Robotics', theme: 'Machines' },
  { symbol: 'BYTE', name: 'Byte Works', theme: 'Machines' },
  { symbol: 'NOVA', name: 'Nova Compute', theme: 'Machines' },
  { symbol: 'GEAR', name: 'Gear Systems', theme: 'Machines' },
  { symbol: 'TIDE', name: 'Tide Energy', theme: 'Elements' },
  { symbol: 'SOLR', name: 'Solar Fields', theme: 'Elements' },
  { symbol: 'MOSS', name: 'Moss Materials', theme: 'Elements' },
  { symbol: 'ORBT', name: 'Orbit Travel', theme: 'Frontiers' },
  { symbol: 'LUMA', name: 'Luma Studios', theme: 'Frontiers' },
  { symbol: 'KITE', name: 'Kite Networks', theme: 'Frontiers' },
] as const;

export const agents = [
  { id: 0, name: 'Scout', strategy: 'Follows momentum', color: '#7054d8' },
  { id: 1, name: 'Sage', strategy: 'Buys the dip', color: '#077d8a' },
  { id: 2, name: 'Spark', strategy: 'Explores the market', color: '#d15c3c' },
] as const;
