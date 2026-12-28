// Loaded only in the disposable Edge test backend. CI runners have no Wi-Fi.
const { network } = require('../../server/pairing-network.cjs')
const selected = { name: 'Browser fixture', ip: '127.0.0.1', prefix: 24 }
network.list = async () => [selected]
network.present = row => row.name === selected.name && row.ip === selected.ip && row.prefix === selected.prefix
