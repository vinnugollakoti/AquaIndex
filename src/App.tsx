import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConnectButton, useSuiClient } from '@mysten/dapp-kit'
import type {
  BalanceChange,
  CoinMetadata,
  SuiObjectResponse,
  SuiSystemStateSummary,
  SuiTransactionBlockResponse,
} from '@mysten/sui/jsonRpc'
import { isValidSuiAddress } from '@mysten/sui/utils'
import './App.css'

type SearchKind = 'wallet' | 'object' | 'package' | 'digest' | 'unknown'

type AssetRow = {
  coinType: string
  symbol: string
  formatted: string
  rawBalance: number
}

type ActivityRow = {
  digest: string
  kind: string
  details: string
  protocol: string
  gasFee: string
  age: string
  timestampMs: number
}

type SearchResult = {
  kind: SearchKind
  normalizedQuery: string
  summary: string
  objectData?: SuiObjectResponse['data']
}

type HomeMetrics = {
  epoch: string
  referenceGasPrice: string
  totalTxBlocks: string
  totalCheckpoints: string
  totalStake: string
  validatorCount: number
}

type DigestDetailTab = 'overview' | 'inputs' | 'transactions' | 'changes' | 'shared' | 'events'

type CoinDisplayMeta = {
  symbol: string
  decimals: number
}

type MoveCallInfo = {
  packageId: string
  moduleName: string
  functionName: string
}

const protocolNames: Record<string, string> = {
  '0x2': 'Sui System',
  '0x6': 'Sui Framework',
}

const DEFAULT_COIN_META: CoinDisplayMeta = { symbol: 'SUI', decimals: 9 }

const short = (value: string, left = 10, right = 8) => {
  if (value.length <= left + right + 3) return value
  return `${value.slice(0, left)}...${value.slice(-right)}`
}

const shortAddress = (value: string) => short(value, 10, 6)
const shortType = (value: string) => short(value, 14, 24)

const formatCoin = (coinType: string) => {
  const tail = coinType.split('::').pop() || coinType
  return tail.length <= 8 ? tail : short(tail, 4, 2)
}

const formatAmount = (raw: string | number | bigint, decimals = 9, maxFractionDigits = 6) => {
  const n = Number(raw)
  if (!Number.isFinite(n)) return '0'
  return (n / 10 ** decimals).toLocaleString(undefined, {
    maximumFractionDigits: maxFractionDigits,
  })
}

const formatInteger = (raw: string | number | bigint) => {
  const n = Number(raw)
  if (!Number.isFinite(n)) return '0'
  return Math.floor(n).toLocaleString()
}

const formatAge = (timestampMs?: number | null) => {
  if (!timestampMs) return '-'
  const seconds = Math.floor((Date.now() - timestampMs) / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  return `${days}d`
}

const stringifyOwner = (owner: unknown) => {
  if (!owner) return 'Unknown'
  if (typeof owner === 'string') return owner
  try {
    return JSON.stringify(owner)
  } catch {
    return 'Unknown'
  }
}

const formatOwnerForTable = (owner: unknown) => {
  if (!owner || typeof owner !== 'object') return '-'

  if ('Shared' in owner) return 'Shared Object'
  if ('ObjectOwner' in owner) return String(owner.ObjectOwner)
  if ('AddressOwner' in owner) return String(owner.AddressOwner)
  if ('Immutable' in owner) return 'Immutable'
  if ('ConsensusAddressOwner' in owner) {
    const consensusOwner = owner as { ConsensusAddressOwner?: { owner?: string } }
    return String(consensusOwner.ConsensusAddressOwner?.owner || '-')
  }

  return '-'
}

const getTxCalls = (tx: SuiTransactionBlockResponse): Array<Record<string, unknown>> => {
  const txKind = tx.transaction?.data?.transaction
  if (!txKind || typeof txKind !== 'object' || !('transactions' in txKind)) {
    return []
  }
  const maybeCalls = txKind.transactions
  return Array.isArray(maybeCalls) ? (maybeCalls as Array<Record<string, unknown>>) : []
}

const getProgrammableData = (tx: SuiTransactionBlockResponse) => {
  const txKind = tx.transaction?.data?.transaction
  if (!txKind || typeof txKind !== 'object') {
    return null
  }
  if (!('kind' in txKind) || txKind.kind !== 'ProgrammableTransaction') {
    return null
  }
  return txKind as {
    inputs?: unknown[]
    transactions?: Array<Record<string, unknown>>
  }
}

const getTxInputs = (tx: SuiTransactionBlockResponse) => {
  const programmable = getProgrammableData(tx)
  const inputs = programmable?.inputs
  return Array.isArray(inputs) ? inputs : []
}

const getDigestTxKind = (tx: SuiTransactionBlockResponse) => {
  const txKind = tx.transaction?.data?.transaction
  if (!txKind || typeof txKind !== 'object') return 'Transaction'
  if ('ProgrammableTransaction' in txKind) return 'ProgrammableTransaction'
  return Object.keys(txKind)[0] || 'Transaction'
}

const packageLabel = (packageId?: string) => {
  if (!packageId) return 'Unknown Package'
  if (packageId === '0x2') return 'Sui Framework'
  if (packageId === '0x6') return 'Sui System'
  return short(packageId, 10, 8)
}

const getMoveCalls = (tx: SuiTransactionBlockResponse): MoveCallInfo[] => {
  const calls = getTxCalls(tx)
  return calls
    .filter((call) => 'MoveCall' in call)
    .map((call) => {
      const moveCall = call.MoveCall as {
        package?: string
        module?: string
        function?: string
      }
      return {
        packageId: moveCall.package || '',
        moduleName: moveCall.module || '',
        functionName: moveCall.function || '',
      }
    })
    .filter((call) => call.packageId.length > 0 || call.functionName.length > 0)
}

const classifyMoveCallType = (tx: SuiTransactionBlockResponse) => {
  const functionNames = getMoveCalls(tx).map((call) => call.functionName.toLowerCase())

  if (functionNames.some((name) => name.includes('borrow'))) return 'Borrow'
  if (functionNames.some((name) => name.includes('withdraw'))) return 'Withdraw'
  if (functionNames.some((name) => name.includes('repay'))) return 'Repay'
  if (functionNames.some((name) => name.includes('deposit'))) return 'Deposit'
  if (functionNames.some((name) => name.includes('stake'))) return 'Stake'
  if (functionNames.some((name) => name.includes('swap'))) return 'Swap'
  if (functionNames.some((name) => name.includes('mint'))) return 'Mint'
  if (functionNames.some((name) => name.includes('burn'))) return 'Burn'
  if (functionNames.some((name) => name.includes('claim'))) return 'Claim'
  if (functionNames.some((name) => name.includes('transfer') || name.includes('send'))) {
    return 'Transfer'
  }
  if (functionNames.length > 0) return 'Contract Interaction'
  return 'Transaction'
}

const ownerAddressFromChange = (change: BalanceChange) => {
  const owner = change?.owner
  if (!owner || typeof owner !== 'object') return undefined
  if ('AddressOwner' in owner) return owner.AddressOwner
  if ('ObjectOwner' in owner) return owner.ObjectOwner
  return undefined
}

const getRelevantBalanceChanges = (tx: SuiTransactionBlockResponse, wallet?: string) => {
  const changes = tx?.balanceChanges || []
  if (!wallet) return changes
  const walletLower = wallet.toLowerCase()
  return changes.filter((change: BalanceChange) => {
    const ownerAddress = ownerAddressFromChange(change)
    return ownerAddress?.toLowerCase() === walletLower
  })
}

const parseProtocol = (tx: SuiTransactionBlockResponse) => {
  const packageId = getMoveCalls(tx)[0]?.packageId
  if (!packageId) return 'Unknown'
  return protocolNames[packageId] || short(packageId, 8, 6)
}

const parseActivityDetail = (
  tx: SuiTransactionBlockResponse,
  coinMetaMap: Map<string, CoinDisplayMeta>,
  wallet?: string,
) => {
  const changes = getRelevantBalanceChanges(tx, wallet)
  const sourceChanges = changes.length > 0 ? changes : tx?.balanceChanges || []
  if (sourceChanges.length === 0) {
    return 'No balance delta'
  }

  const sortedByMagnitude = [...sourceChanges].sort(
    (a, b) => Math.abs(Number(b.amount || 0)) - Math.abs(Number(a.amount || 0)),
  )
  const preferredNonSui = sortedByMagnitude.find(
    (change) => change.coinType && change.coinType !== '0x2::sui::SUI',
  )
  const pick = preferredNonSui || sortedByMagnitude[0]

  const amount = Number(pick?.amount || 0)
  const coinType = String(pick?.coinType || '0x2::sui::SUI')
  const metadata = coinMetaMap.get(coinType) || {
    symbol: formatCoin(coinType),
    decimals: DEFAULT_COIN_META.decimals,
  }
  const sign = amount > 0 ? '+' : ''
  return `${sign}${formatAmount(amount, metadata.decimals, 3)} ${metadata.symbol}`
}

const parseTotalGasFee = (tx: SuiTransactionBlockResponse) => {
  const gasUsed = tx.effects?.gasUsed
  if (!gasUsed) return '0 SUI'

  const computationCost = Number(gasUsed.computationCost || 0)
  const storageCost = Number(gasUsed.storageCost || 0)
  const storageRebate = Number(gasUsed.storageRebate || 0)
  const totalMist = Math.max(0, computationCost + storageCost - storageRebate)

  return `${formatAmount(totalMist, 9, 8)} SUI`
}

const dedupeByDigest = (rows: SuiTransactionBlockResponse[]) => {
  const seen = new Set<string>()
  return rows.filter((row) => {
    if (!row?.digest || seen.has(row.digest)) return false
    seen.add(row.digest)
    return true
  })
}

const mergeActivityRows = (prev: ActivityRow[], incoming: ActivityRow[]) => {
  const byDigest = new Map<string, ActivityRow>()
  for (const row of prev) byDigest.set(row.digest, row)
  for (const row of incoming) byDigest.set(row.digest, row)
  return Array.from(byDigest.values())
    .sort((a, b) => b.timestampMs - a.timestampMs)
    .slice(0, 50)
}

const getDigestFromPath = () => {
  const match = window.location.pathname.match(/^\/tx\/([^/]+)$/)
  if (!match?.[1]) return null
  return decodeURIComponent(match[1])
}

const getAddressFromPath = () => {
  const match = window.location.pathname.match(/^\/address\/([^/]+)$/)
  if (!match?.[1]) return null
  return decodeURIComponent(match[1])
}

function App() {
  const suiClient = useSuiClient()

  const [searchInput, setSearchInput] = useState('')
  const [activeQuery, setActiveQuery] = useState('')
  const [result, setResult] = useState<SearchResult | null>(null)
  const [assets, setAssets] = useState<AssetRow[]>([])
  const [activity, setActivity] = useState<ActivityRow[]>([])
  const [digestTx, setDigestTx] = useState<SuiTransactionBlockResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)
  const [activeTab, setActiveTab] = useState<'portfolio' | 'activity'>('activity')
  const [homeMetrics, setHomeMetrics] = useState<HomeMetrics | null>(null)
  const [homeActivity, setHomeActivity] = useState<ActivityRow[]>([])
  const [routeDigest, setRouteDigest] = useState<string | null>(getDigestFromPath())
  const [routeAddress, setRouteAddress] = useState<string | null>(getAddressFromPath())
  const [digestDetailTab, setDigestDetailTab] = useState<DigestDetailTab>('overview')
  const [digestRawJson, setDigestRawJson] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const pollingRef = useRef<number | null>(null)
  const homePollingRef = useRef<number | null>(null)
  const coinMetaRef = useRef<Map<string, CoinDisplayMeta>>(
    new Map<string, CoinDisplayMeta>([['0x2::sui::SUI', DEFAULT_COIN_META]]),
  )

  const canSearch = useMemo(() => searchInput.trim().length > 0, [searchInput])
  const isDigestPage = Boolean(routeDigest)
  const isAddressPage = Boolean(routeAddress)

  const navigateHome = useCallback(() => {
    if (window.location.pathname !== '/') {
      window.history.pushState({}, '', '/')
    }
    setRouteDigest(null)
    setRouteAddress(null)
  }, [])

  const navigateToDigest = useCallback((digest: string) => {
    const targetPath = `/tx/${encodeURIComponent(digest)}`
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath)
    }
    setRouteDigest(digest)
    setRouteAddress(null)
  }, [])

  const navigateToAddress = useCallback((address: string) => {
    const targetPath = `/address/${encodeURIComponent(address)}`
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath)
    }
    setRouteAddress(address)
    setRouteDigest(null)
  }, [])

  const copyValue = useCallback(async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current))
      }, 1200)
    } catch {
      setCopiedKey(null)
    }
  }, [])

  const classifyQuery = useCallback(async (query: string): Promise<SearchResult> => {
    const normalizedQuery = query.trim()

    try {
      const tx = await suiClient.getTransactionBlock({
        digest: normalizedQuery,
        options: { showEffects: true },
      })
      if (tx?.digest) {
        return {
          kind: 'digest',
          normalizedQuery,
          summary: 'Transaction digest detected',
        }
      }
    } catch {
      // Not a digest.
    }

    try {
      const obj = await suiClient.getObject({
        id: normalizedQuery,
        options: {
          showType: true,
          showOwner: true,
          showDisplay: true,
          showContent: true,
        },
      })

      if (obj?.data) {
        const isPackage = obj.data.type === 'package'
        return {
          kind: isPackage ? 'package' : 'object',
          normalizedQuery,
          summary: isPackage ? 'Move package detected' : 'On-chain object detected',
          objectData: obj.data,
        }
      }
    } catch {
      // Not an object.
    }

    if (isValidSuiAddress(normalizedQuery)) {
      return {
        kind: 'wallet',
        normalizedQuery,
        summary: 'Wallet address detected',
      }
    }

    return {
      kind: 'unknown',
      normalizedQuery,
      summary: 'Could not classify this value on Sui mainnet',
    }
  }, [suiClient])

  const ensureCoinMetadata = useCallback(async (coinTypes: string[]) => {
    const uniqueTypes = [...new Set(coinTypes)].filter(Boolean)
    const missingTypes = uniqueTypes.filter((coinType) => !coinMetaRef.current.has(coinType))
    if (missingTypes.length === 0) return

    await Promise.all(
      missingTypes.map(async (coinType) => {
        try {
          const metadata = (await suiClient.getCoinMetadata({ coinType })) as CoinMetadata | null
          if (metadata) {
            coinMetaRef.current.set(coinType, {
              symbol: metadata.symbol || formatCoin(coinType),
              decimals: Number.isFinite(metadata.decimals)
                ? metadata.decimals
                : DEFAULT_COIN_META.decimals,
            })
            return
          }
        } catch {
          // Fallback
        }

        coinMetaRef.current.set(coinType, {
          symbol: formatCoin(coinType),
          decimals: DEFAULT_COIN_META.decimals,
        })
      }),
    )
  }, [suiClient])

  const resolveCoinTypesForTx = useCallback((txs: SuiTransactionBlockResponse[], wallet?: string) => {
    const coinTypes = new Set<string>()
    for (const tx of txs) {
      const changes = getRelevantBalanceChanges(tx, wallet)
      const sourceChanges = changes.length > 0 ? changes : tx.balanceChanges || []
      for (const change of sourceChanges) {
        if (change?.coinType) {
          coinTypes.add(change.coinType)
        }
      }
    }
    return [...coinTypes]
  }, [])

  const toActivityRow = useCallback((tx: SuiTransactionBlockResponse, wallet?: string): ActivityRow => {
    return {
      digest: tx.digest,
      kind: classifyMoveCallType(tx),
      details: parseActivityDetail(tx, coinMetaRef.current, wallet),
      protocol: parseProtocol(tx),
      gasFee: parseTotalGasFee(tx),
      age: formatAge(Number(tx.timestampMs || 0)),
      timestampMs: Number(tx.timestampMs || 0),
    }
  }, [])

  const fetchHomeData = useCallback(async () => {
    const [systemState, latestCheckpoint, totalTxBlocks, recentTx] = await Promise.all([
      suiClient.getLatestSuiSystemState(),
      suiClient.getLatestCheckpointSequenceNumber(),
      suiClient.getTotalTransactionBlocks(),
      suiClient.queryTransactionBlocks({
        limit: 20,
        options: {
          showEffects: true,
          showBalanceChanges: true,
          showInput: true,
        },
      }),
    ])

    const typedSystemState = systemState as SuiSystemStateSummary
    const recentRows = (recentTx.data || [])
      .sort((a, b) => Number(b.timestampMs || 0) - Number(a.timestampMs || 0))
      .slice(0, 12)

    await ensureCoinMetadata(resolveCoinTypesForTx(recentRows))

    setHomeMetrics({
      epoch: formatInteger(typedSystemState.epoch),
      referenceGasPrice: `${formatAmount(typedSystemState.referenceGasPrice, 9, 8)} SUI`,
      totalTxBlocks: formatInteger(totalTxBlocks),
      totalCheckpoints: formatInteger(latestCheckpoint),
      totalStake: `${formatAmount(typedSystemState.totalStake, 9, 2)} SUI`,
      validatorCount: typedSystemState.activeValidators.length,
    })
    setHomeActivity(recentRows.map((tx) => toActivityRow(tx)))
  }, [ensureCoinMetadata, resolveCoinTypesForTx, suiClient, toActivityRow])

  const fetchWalletData = useCallback(async (address: string) => {
    const [balances, fromTx, toTx] = await Promise.all([
      suiClient.getAllBalances({ owner: address }),
      suiClient.queryTransactionBlocks({
        limit: 20,
        filter: { FromAddress: address },
        options: {
          showEffects: true,
          showBalanceChanges: true,
          showInput: true,
        },
      }),
      suiClient.queryTransactionBlocks({
        limit: 20,
        filter: { ToAddress: address },
        options: {
          showEffects: true,
          showBalanceChanges: true,
          showInput: true,
        },
      }),
    ])

    const rows: AssetRow[] = balances
      .filter((b) => Number(b.totalBalance) > 0)
      .map((b) => ({
        coinType: b.coinType,
        symbol: formatCoin(b.coinType),
        formatted: formatAmount(b.totalBalance),
        rawBalance: Number(b.totalBalance),
      }))
      .sort((a, b) => b.rawBalance - a.rawBalance)

    const merged = dedupeByDigest([...(fromTx.data || []), ...(toTx.data || [])])
      .sort((a, b) => Number(b.timestampMs || 0) - Number(a.timestampMs || 0))
      .slice(0, 30)

    await ensureCoinMetadata(resolveCoinTypesForTx(merged, address))

    setAssets(rows)
    setActivity(merged.map((tx) => toActivityRow(tx, address)))
  }, [ensureCoinMetadata, resolveCoinTypesForTx, suiClient, toActivityRow])

  const refreshWalletActivity = useCallback(async (address: string) => {
    const [fromTx, toTx] = await Promise.all([
      suiClient.queryTransactionBlocks({
        limit: 20,
        filter: { FromAddress: address },
        options: {
          showEffects: true,
          showBalanceChanges: true,
          showInput: true,
        },
      }),
      suiClient.queryTransactionBlocks({
        limit: 20,
        filter: { ToAddress: address },
        options: {
          showEffects: true,
          showBalanceChanges: true,
          showInput: true,
        },
      }),
    ])

    const merged = dedupeByDigest([...(fromTx.data || []), ...(toTx.data || [])])
      .sort((a, b) => Number(b.timestampMs || 0) - Number(a.timestampMs || 0))
      .slice(0, 30)

    await ensureCoinMetadata(resolveCoinTypesForTx(merged, address))
    const rows = merged.map((tx) => toActivityRow(tx, address))
    setActivity((prev) => mergeActivityRows(prev, rows))
    setUpdatedAt(Date.now())
  }, [ensureCoinMetadata, resolveCoinTypesForTx, suiClient, toActivityRow])

  const fetchPackageActivity = useCallback(async (packageId: string) => {
    const res = await suiClient.queryTransactionBlocks({
      limit: 80,
      options: {
        showEffects: true,
        showBalanceChanges: true,
        showInput: true,
      },
    })

    const filtered = (res.data || []).filter((tx) => {
      const calls = getMoveCalls(tx)
      return calls.some((call) => call.packageId === packageId)
    })

    await ensureCoinMetadata(resolveCoinTypesForTx(filtered))
    setActivity(filtered.slice(0, 40).map((tx) => toActivityRow(tx)))
    setUpdatedAt(Date.now())
  }, [ensureCoinMetadata, resolveCoinTypesForTx, suiClient, toActivityRow])

  const refreshPackageActivity = useCallback(async (packageId: string) => {
    const res = await suiClient.queryTransactionBlocks({
      limit: 80,
      options: {
        showEffects: true,
        showBalanceChanges: true,
        showInput: true,
      },
    })

    const filtered = (res.data || []).filter((tx) => {
      const calls = getMoveCalls(tx)
      return calls.some((call) => call.packageId === packageId)
    })

    await ensureCoinMetadata(resolveCoinTypesForTx(filtered))
    const rows = filtered.slice(0, 40).map((tx) => toActivityRow(tx))
    setActivity((prev) => mergeActivityRows(prev, rows))
    setUpdatedAt(Date.now())
  }, [ensureCoinMetadata, resolveCoinTypesForTx, suiClient, toActivityRow])

  const fetchDigestDetails = useCallback(async (digest: string) => {
    const tx = await suiClient.getTransactionBlock({
      digest,
      options: {
        showEffects: true,
        showBalanceChanges: true,
        showInput: true,
        showEvents: true,
        showObjectChanges: true,
      },
    })
    await ensureCoinMetadata(resolveCoinTypesForTx([tx]))
    setDigestTx(tx)
  }, [ensureCoinMetadata, resolveCoinTypesForTx, suiClient])

  const runSearch = useCallback(async (query: string) => {
    setLoading(true)
    setError('')

    if (pollingRef.current) {
      window.clearInterval(pollingRef.current)
      pollingRef.current = null
    }

    try {
      const detection = await classifyQuery(query)
      setResult(detection)
      setActiveQuery(detection.normalizedQuery)
      setAssets([])
      setActivity([])
      setDigestTx(null)

      if (detection.kind === 'wallet') {
        navigateToAddress(detection.normalizedQuery)
        setActiveTab('activity')
        await fetchWalletData(detection.normalizedQuery)
      } else if (detection.kind === 'digest') {
        navigateToDigest(detection.normalizedQuery)
        setDigestDetailTab('overview')
        setDigestRawJson(false)
        await fetchDigestDetails(detection.normalizedQuery)
      } else if (detection.kind === 'package') {
        navigateHome()
        await fetchPackageActivity(detection.normalizedQuery)
      } else if (detection.kind === 'object' || detection.kind === 'unknown') {
        navigateHome()
      }

      setUpdatedAt(Date.now())
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'Failed to fetch data from Sui RPC'
      setError(message)
    } finally {
      setLoading(false)
    }
  }, [classifyQuery, fetchDigestDetails, fetchPackageActivity, fetchWalletData, navigateHome, navigateToAddress, navigateToDigest])

  useEffect(() => {
    if (!activeQuery || !result) return
    if (result.kind !== 'package' && result.kind !== 'wallet') return

    pollingRef.current = window.setInterval(() => {
      if (result.kind === 'package') {
        void refreshPackageActivity(activeQuery)
      } else if (result.kind === 'wallet') {
        void refreshWalletActivity(activeQuery)
      }
    }, 10000)

    return () => {
      if (pollingRef.current) {
        window.clearInterval(pollingRef.current)
      }
    }
  }, [activeQuery, refreshPackageActivity, refreshWalletActivity, result])

  useEffect(() => {
    void fetchHomeData()

    homePollingRef.current = window.setInterval(() => {
      void fetchHomeData()
    }, 15000)

    return () => {
      if (homePollingRef.current) {
        window.clearInterval(homePollingRef.current)
      }
    }
  }, [fetchHomeData])

  useEffect(() => {
    const onPopState = () => {
      setRouteDigest(getDigestFromPath())
      setRouteAddress(getAddressFromPath())
    }
    window.addEventListener('popstate', onPopState)
    return () => {
      window.removeEventListener('popstate', onPopState)
    }
  }, [])

  useEffect(() => {
    if (!routeDigest) return
    setSearchInput(routeDigest)
    setDigestDetailTab('overview')
    setDigestRawJson(false)
    setResult({
      kind: 'digest',
      normalizedQuery: routeDigest,
      summary: 'Transaction digest detected',
    })
    setActiveQuery(routeDigest)
    setAssets([])
    setActivity([])
    setError('')
    void fetchDigestDetails(routeDigest)
  }, [fetchDigestDetails, routeDigest])

  useEffect(() => {
    if (!routeAddress) return
    setSearchInput(routeAddress)
    setResult({
      kind: 'wallet',
      normalizedQuery: routeAddress,
      summary: 'Wallet address detected',
    })
    setActiveQuery(routeAddress)
    setDigestTx(null)
    setError('')
    setActiveTab('activity')
    void fetchWalletData(routeAddress)
  }, [fetchWalletData, routeAddress])

  const onSearch = async (evt: React.FormEvent) => {
    evt.preventDefault()
    const query = searchInput.trim()
    if (!query) return
    await runSearch(query)
  }

  const digestInputs = digestTx ? getTxInputs(digestTx) : []
  const digestTransactions = digestTx ? getTxCalls(digestTx) : []
  const digestEvents = digestTx && Array.isArray(digestTx.events) ? digestTx.events : []
  const digestObjectChanges =
    digestTx && Array.isArray(digestTx.objectChanges)
      ? (digestTx.objectChanges as Array<Record<string, unknown>>)
      : []
  const digestSharedObjects =
    digestTx && Array.isArray(digestTx.effects?.sharedObjects) ? digestTx.effects.sharedObjects : []

  const gasData = digestTx?.transaction?.data?.gasData
  const gasBudget = gasData?.budget ? `${formatAmount(gasData.budget, 9, 8)} SUI` : '-'
  const gasPaymentObject =
    Array.isArray(gasData?.payment) && gasData.payment.length > 0
      ? gasData.payment[0]?.objectId
      : '-'
  const currentWalletAddress = result?.kind === 'wallet' ? result.normalizedQuery : routeAddress
  const renderCopyButton = (value: string, key: string) => (
    <button
      type="button"
      className={`copy-btn ${copiedKey === key ? 'copied' : ''}`}
      onClick={() => void copyValue(value, key)}
      aria-label={copiedKey === key ? 'Copied' : 'Copy value'}
      title={copiedKey === key ? 'Copied' : 'Copy'}
    >
      <span className="copy-icon">{copiedKey === key ? '✓' : '⧉'}</span>
    </button>
  )

  return (
    <div className="app-shell">
      <div className="bg-grid" aria-hidden />
      <main className="content">
        <section className="top-nav panel">
          <button type="button" className="nav-brand brand-link" onClick={navigateHome}>
            <span className="compass-logo" aria-hidden>
              <svg viewBox="0 0 24 24" role="img">
                <circle cx="12" cy="12" r="10" />
                <path d="M9.2 14.8L11 11l3.8-1.8L13 13l-3.8 1.8z" />
              </svg>
            </span>
            <p className="brand">AquaIndex</p>
          </button>
          <ConnectButton />
        </section>

        {!isDigestPage && !isAddressPage && (
          <section className="hero panel">
          <h1>Search Anything on Sui</h1>
          <p className="hero-sub">
            Wallets, objects, package ids, and transaction digests with live on-chain analytics.
          </p>
          <form onSubmit={onSearch} className="search-form single-row hero-search">
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search anything on Sui"
            />
            <button type="submit" disabled={!canSearch || loading}>
              {loading ? 'Searching...' : 'Search'}
            </button>
          </form>
          <div className="token-strip">
            <span>Trending:</span>
            <span>SUI</span>
            <span>USDC</span>
            <span>WAL</span>
            <span>DEEP</span>
            <span>CETUS</span>
          </div>
          {result && (
            <div className="result-strip">
              <span className={`badge badge-${result.kind}`}>{result.kind}</span>
              <span>{result.summary}</span>
              <code>{short(result.normalizedQuery, 18, 14)}</code>
            </div>
          )}
          {error && <p className="error">{error}</p>}
          </section>
        )}

        {isAddressPage && currentWalletAddress && (
          <section className="panel wallet-hero">
            <div className="wallet-hero-left">
              <div className="wallet-avatar" aria-hidden>
                <svg viewBox="0 0 24 24" role="img">
                  <path d="M12 2c4.96 0 9 4.04 9 9 0 3.34-1.82 6.25-4.53 7.81l-1.2-2.08A6.99 6.99 0 0 0 19 11c0-3.86-3.14-7-7-7z" />
                  <path d="M12 22c-4.96 0-9-4.04-9-9 0-3.34 1.82-6.25 4.53-7.81l1.2 2.08A6.99 6.99 0 0 0 5 13c0 3.86 3.14 7 7 7z" />
                </svg>
              </div>
              <div>
                <p className="k">Accounts</p>
                <p className="wallet-address-line mono" title={currentWalletAddress}>
                  <span>{shortAddress(currentWalletAddress)}</span>
                  {renderCopyButton(currentWalletAddress, 'wallet-address-header')}
                </p>
              </div>
            </div>
          </section>
        )}

        {!isDigestPage && !isAddressPage && (
          <section className="metrics-grid">
          <article className="metric-card panel">
            <p className="k">Epoch</p>
            <p className="metric">{homeMetrics?.epoch || '-'}</p>
          </article>
          <article className="metric-card panel">
            <p className="k">Reference Gas</p>
            <p className="metric">{homeMetrics?.referenceGasPrice || '-'}</p>
          </article>
          <article className="metric-card panel">
            <p className="k">Total Tx Blocks</p>
            <p className="metric">{homeMetrics?.totalTxBlocks || '-'}</p>
          </article>
          <article className="metric-card panel">
            <p className="k">Total Checkpoints</p>
            <p className="metric">{homeMetrics?.totalCheckpoints || '-'}</p>
          </article>
          <article className="metric-card panel">
            <p className="k">Total Stake</p>
            <p className="metric">{homeMetrics?.totalStake || '-'}</p>
          </article>
          <article className="metric-card panel">
            <p className="k">Active Validators</p>
            <p className="metric">{homeMetrics?.validatorCount ?? '-'}</p>
          </article>
          </section>
        )}

        {!isDigestPage && !isAddressPage && (
          <section className="panel">
          <div className="section-head">
            <h2>Latest Transactions</h2>
            <p>Auto-refresh every 15s</p>
          </div>
          {homeActivity.length === 0 ? (
            <p className="hint">Loading latest transactions...</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Digest</th>
                  <th>Details</th>
                  <th>Protocol</th>
                  <th>Gas</th>
                  <th>Age</th>
                </tr>
              </thead>
              <tbody>
                {homeActivity.map((tx) => (
                  <tr key={`home-${tx.digest}`}>
                    <td>{tx.kind}</td>
                    <td title={tx.digest}>{short(tx.digest, 8, 7)}</td>
                    <td>{tx.details}</td>
                    <td>{tx.protocol}</td>
                    <td>{tx.gasFee}</td>
                    <td>{tx.age}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          </section>
        )}

        {result?.kind === 'wallet' && (
          <section className="panel">
            <div className="tabs">
              <button
                type="button"
                className={`tab-btn ${activeTab === 'portfolio' ? 'active' : ''}`}
                onClick={() => setActiveTab('portfolio')}
              >
                Portfolio
              </button>
              <button
                type="button"
                className={`tab-btn ${activeTab === 'activity' ? 'active' : ''}`}
                onClick={() => setActiveTab('activity')}
              >
                Activity
              </button>
            </div>

            {activeTab === 'portfolio' && (
              <div>
                <h2>Portfolio</h2>
                {assets.length === 0 ? (
                  <p className="hint">No token balances found.</p>
                ) : (
                  <table className="object-change-table">
                    <thead>
                      <tr>
                        <th>Asset</th>
                        <th>Type</th>
                        <th>Balance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {assets.map((asset) => (
                        <tr key={asset.coinType}>
                          <td>{asset.symbol}</td>
                          <td title={asset.coinType}>{short(asset.coinType, 12, 8)}</td>
                          <td>{asset.formatted}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {activeTab === 'activity' && (
              <div>
                <h2>Activity</h2>
                {activity.length === 0 ? (
                  <p className="hint">No activity records yet.</p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Type</th>
                        <th>Digest</th>
                        <th>Activity Details</th>
                        <th>Protocol</th>
                        <th>Gas Fee</th>
                        <th>Age</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activity.map((tx) => (
                        <tr key={tx.digest}>
                          <td>{tx.kind}</td>
                          <td title={tx.digest}>{short(tx.digest, 8, 7)}</td>
                          <td>{tx.details}</td>
                          <td>{tx.protocol}</td>
                          <td>{tx.gasFee}</td>
                          <td>{tx.age}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </section>
        )}

        {result?.kind === 'package' && (
          <section className="panel">
            <div className="section-head">
              <h2>Package Activity</h2>
              <p>
                Live polling every 10s
                {updatedAt ? ` | Last updated ${new Date(updatedAt).toLocaleTimeString()}` : ''}
              </p>
            </div>
            {activity.length === 0 ? (
              <p className="hint">No package transactions found in recent blocks.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Digest</th>
                    <th>Activity Details</th>
                    <th>Protocol</th>
                    <th>Gas Fee</th>
                    <th>Age</th>
                  </tr>
                </thead>
                <tbody>
                  {activity.map((tx) => (
                    <tr key={tx.digest}>
                      <td>{tx.kind}</td>
                      <td title={tx.digest}>{short(tx.digest, 8, 7)}</td>
                      <td>{tx.details}</td>
                      <td>{tx.protocol}</td>
                      <td>{tx.gasFee}</td>
                      <td>{tx.age}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}

        {isDigestPage && result?.kind === 'digest' && digestTx && (
          <section className="panel digest-details">
            <div className="section-head">
              <div>
                <p className="k">Transaction Blocks</p>
                <h2>Transaction Block</h2>
              </div>
              <div className="digest-top-actions">
                <label className="raw-toggle">
                  <span>Raw JSON</span>
                  <input
                    type="checkbox"
                    checked={digestRawJson}
                    onChange={(e) => setDigestRawJson(e.target.checked)}
                  />
                </label>
                <button type="button" className="tab-btn" onClick={navigateHome}>
                  Back to Home
                </button>
              </div>
            </div>

            <div className="digest-tabs">
              <button
                type="button"
                className={`tab-btn ${digestDetailTab === 'overview' ? 'active' : ''}`}
                onClick={() => setDigestDetailTab('overview')}
              >
                Overview
              </button>
              <button
                type="button"
                className={`tab-btn ${digestDetailTab === 'inputs' ? 'active' : ''}`}
                onClick={() => setDigestDetailTab('inputs')}
              >
                Inputs
              </button>
              <button
                type="button"
                className={`tab-btn ${digestDetailTab === 'transactions' ? 'active' : ''}`}
                onClick={() => setDigestDetailTab('transactions')}
              >
                Transactions
              </button>
              <button
                type="button"
                className={`tab-btn ${digestDetailTab === 'changes' ? 'active' : ''}`}
                onClick={() => setDigestDetailTab('changes')}
              >
                Changes
              </button>
              <button
                type="button"
                className={`tab-btn ${digestDetailTab === 'shared' ? 'active' : ''}`}
                onClick={() => setDigestDetailTab('shared')}
              >
                Shared Objects
              </button>
              <button
                type="button"
                className={`tab-btn ${digestDetailTab === 'events' ? 'active' : ''}`}
                onClick={() => setDigestDetailTab('events')}
              >
                Events
              </button>
            </div>

            {digestRawJson && (
              <pre className="raw-json">{JSON.stringify(digestTx, null, 2)}</pre>
            )}

            {!digestRawJson && digestDetailTab === 'overview' && (
              <>
                <div className="tx-status-banner">
                  <span
                    className={`status-pill ${
                      digestTx.effects?.status?.status === 'success' ? 'success' : 'failed'
                    }`}
                  >
                    {digestTx.effects?.status?.status === 'success' ? 'Success' : 'Failed'}
                  </span>
                </div>
                <table className="kv-table">
                  <tbody>
                    <tr>
                      <th>Transaction Type</th>
                      <td>
                        <span className="copyable-inline">
                          <span>{getDigestTxKind(digestTx)}</span>
                          {renderCopyButton(getDigestTxKind(digestTx), 'overview-tx-type')}
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <th>Digest</th>
                      <td className="mono">
                        <span className="copyable-inline" title={digestTx.digest}>
                          <span>{shortAddress(digestTx.digest)}</span>
                          {renderCopyButton(digestTx.digest, 'overview-digest')}
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <th>Checkpoint Seq. Number</th>
                      <td>{digestTx.checkpoint || '-'}</td>
                    </tr>
                    <tr>
                      <th>Timestamp</th>
                      <td>
                        {digestTx.timestampMs
                          ? new Date(Number(digestTx.timestampMs)).toLocaleString()
                          : 'Unknown'}
                      </td>
                    </tr>
                    <tr>
                      <th>Sender</th>
                      <td className="mono">
                        {digestTx.transaction?.data?.sender ? (
                          <span className="copyable-inline" title={digestTx.transaction.data.sender}>
                            <span>{shortAddress(digestTx.transaction.data.sender)}</span>
                            {renderCopyButton(digestTx.transaction.data.sender, 'overview-sender')}
                          </span>
                        ) : (
                          'Unknown'
                        )}
                      </td>
                    </tr>
                    <tr>
                      <th>Total Gas Fee</th>
                      <td>{parseTotalGasFee(digestTx)}</td>
                    </tr>
                    <tr>
                      <th>Gas Budget</th>
                      <td>{gasBudget}</td>
                    </tr>
                    <tr>
                      <th>Gas Payment Object</th>
                      <td className="mono">
                        {gasPaymentObject !== '-' ? (
                          <span className="copyable-inline" title={gasPaymentObject}>
                            <span>{shortAddress(gasPaymentObject)}</span>
                            {renderCopyButton(gasPaymentObject, 'overview-gas-payment')}
                          </span>
                        ) : (
                          '-'
                        )}
                      </td>
                    </tr>
                    <tr>
                      <th>Gas Object Owner</th>
                      <td className="mono">
                        {gasData?.owner && typeof gasData.owner === 'string' ? (
                          <span className="copyable-inline" title={gasData.owner}>
                            <span>{shortAddress(gasData.owner)}</span>
                            {renderCopyButton(gasData.owner, 'overview-gas-owner')}
                          </span>
                        ) : (
                          stringifyOwner(gasData?.owner)
                        )}
                      </td>
                    </tr>
                    <tr>
                      <th>User Signature</th>
                      <td className="mono">
                        {digestTx.transaction?.txSignatures?.[0]
                          ? short(digestTx.transaction.txSignatures[0], 30, 18)
                          : '-'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </>
            )}

            {!digestRawJson && digestDetailTab === 'inputs' && (
              <div>
                <h3>Inputs</h3>
                {digestInputs.length === 0 ? (
                  <p className="hint">No inputs found.</p>
                ) : (
                  <div className="list-cards">
                    {digestInputs.map((input, index) => (
                      <details key={`input-${index}`} className="row-card">
                        <summary>
                          <span>Input {index}</span>
                          <span className="mono">
                            {typeof input === 'object' && input ? 'Object' : String(input)}
                          </span>
                        </summary>
                        <pre>{JSON.stringify(input, null, 2)}</pre>
                      </details>
                    ))}
                  </div>
                )}
              </div>
            )}

            {!digestRawJson && digestDetailTab === 'transactions' && (
              <div>
                <h3>Transactions</h3>
                {digestTransactions.length === 0 ? (
                  <p className="hint">No transaction instructions found.</p>
                ) : (
                  <div className="list-cards">
                    {digestTransactions.map((instruction, index) => {
                      const instructionType = Object.keys(instruction)[0] || 'Instruction'
                      const isMoveCall = 'MoveCall' in instruction
                      const moveCall = isMoveCall
                        ? (instruction.MoveCall as {
                            package?: string
                            module?: string
                            function?: string
                            type_arguments?: string[]
                            arguments?: unknown[]
                          })
                        : null
                      return (
                        <details key={`tx-ins-${index}`} className="row-card">
                          <summary>
                            <span>{instructionType}</span>
                            <span className="mono">
                              {isMoveCall
                                ? `${moveCall?.module || '-'}::${moveCall?.function || '-'}`
                                : short(JSON.stringify(instruction), 50, 18)}
                            </span>
                          </summary>
                          {isMoveCall && moveCall ? (
                            <div className="movecall-content">
                              <div className="movecall-row">
                                <p className="k">Package</p>
                                <p className="v mono">
                                  {moveCall.package ? (
                                    <span className="copyable-inline" title={moveCall.package}>
                                      <span>
                                        {packageLabel(moveCall.package)} ({shortAddress(moveCall.package)})
                                      </span>
                                      {renderCopyButton(moveCall.package, `movecall-pkg-${index}`)}
                                    </span>
                                  ) : (
                                    packageLabel(moveCall.package)
                                  )}
                                </p>
                              </div>
                              <div className="movecall-row">
                                <p className="k">Module</p>
                                <p className="v">
                                  {moveCall.module ? (
                                    <span className="copyable-inline">
                                      <span>{moveCall.module}</span>
                                      {renderCopyButton(moveCall.module, `movecall-module-${index}`)}
                                    </span>
                                  ) : (
                                    '-'
                                  )}
                                </p>
                              </div>
                              <div className="movecall-row">
                                <p className="k">Function</p>
                                <p className="v">
                                  {moveCall.function ? (
                                    <span className="copyable-inline">
                                      <span>{moveCall.function}</span>
                                      {renderCopyButton(moveCall.function, `movecall-fn-${index}`)}
                                    </span>
                                  ) : (
                                    '-'
                                  )}
                                </p>
                              </div>
                              <div className="movecall-row">
                                <p className="k">Arguments</p>
                                <pre>{JSON.stringify(moveCall.arguments || [], null, 2)}</pre>
                              </div>
                              <div className="movecall-row">
                                <p className="k">Type Arguments</p>
                                {Array.isArray(moveCall.type_arguments) && moveCall.type_arguments.length > 0 ? (
                                  <div className="type-args">
                                    {moveCall.type_arguments.map((arg, idx) => (
                                      <p className="v mono copyable-inline" title={arg} key={`${arg}-${idx}`}>
                                        <span>{shortType(arg)}</span>
                                        {renderCopyButton(arg, `movecall-typearg-${index}-${idx}`)}
                                      </p>
                                    ))}
                                  </div>
                                ) : (
                                  <p className="v">-</p>
                                )}
                              </div>
                            </div>
                          ) : (
                            <pre>{JSON.stringify(instruction, null, 2)}</pre>
                          )}
                        </details>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            {!digestRawJson && digestDetailTab === 'changes' && (
              <div>
                <h3>Balance Change</h3>
                {digestTx.balanceChanges && digestTx.balanceChanges.length > 0 ? (
                  <table>
                    <thead>
                      <tr>
                        <th>ID</th>
                        <th>Type</th>
                        <th>Change</th>
                        <th>Currency</th>
                      </tr>
                    </thead>
                    <tbody>
                      {digestTx.balanceChanges.map((change, index) => {
                        const ownerAddress = ownerAddressFromChange(change)
                        const coinType = change.coinType || '0x2::sui::SUI'
                        const meta = coinMetaRef.current.get(coinType) || {
                          symbol: formatCoin(coinType),
                          decimals: 9,
                        }
                        const amount = Number(change.amount || 0)
                        return (
                          <tr key={`bal-change-${index}`}>
                            <td className="mono" title={ownerAddress || 'Unknown'}>
                              {ownerAddress ? (
                                <span className="copyable-inline">
                                  <span>{shortAddress(ownerAddress)}</span>
                                  {renderCopyButton(ownerAddress, `bal-owner-${index}`)}
                                </span>
                              ) : (
                                'Unknown'
                              )}
                            </td>
                            <td>Account</td>
                            <td>{`${amount > 0 ? '+' : ''}${formatAmount(amount, meta.decimals, 6)}`}</td>
                            <td>{meta.symbol}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                ) : (
                  <p className="hint">No balance changes found.</p>
                )}

                <h3>Object Change</h3>
                {digestObjectChanges.length > 0 ? (
                  <table>
                    <thead>
                      <tr>
                        <th>Object ID</th>
                        <th>Current Owner</th>
                        <th>Type</th>
                        <th>Status</th>
                        <th>Version</th>
                      </tr>
                    </thead>
                    <tbody>
                      {digestObjectChanges.map((change, index) => {
                        const status = String(change.type || '-')
                        const objectId = String(change.objectId || '-')
                        const ownerText = formatOwnerForTable(change.owner)
                        const objectType = String(change.objectType || '-')
                        return (
                          <tr key={`obj-change-${index}`}>
                            <td className="mono" title={objectId}>
                              <span className="copyable-inline">
                                <span>{shortAddress(objectId)}</span>
                                {renderCopyButton(objectId, `obj-id-${index}`)}
                              </span>
                            </td>
                            <td className="mono" title={ownerText}>
                              {ownerText === 'Shared Object' || ownerText === '-' ? (
                                ownerText
                              ) : (
                                <span className="copyable-inline">
                                  <span>{shortAddress(ownerText)}</span>
                                  {renderCopyButton(ownerText, `obj-owner-${index}`)}
                                </span>
                              )}
                            </td>
                            <td className="mono" title={objectType}>
                              <span className="copyable-inline">
                                <span>{shortType(objectType)}</span>
                                {renderCopyButton(objectType, `obj-type-${index}`)}
                              </span>
                            </td>
                            <td className="status-cell">
                              <span className={`status-pill ${status.includes('created') ? 'success' : 'updated'}`}>
                                {status}
                              </span>
                            </td>
                            <td>{String(change.version || '-')}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                ) : (
                  <p className="hint">No object changes found.</p>
                )}
              </div>
            )}

            {!digestRawJson && digestDetailTab === 'shared' && (
              <div>
                <h3>Shared Objects</h3>
                {digestSharedObjects.length === 0 ? (
                  <p className="hint">No shared objects found.</p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Shared Object</th>
                        <th>Digest</th>
                        <th>Version</th>
                      </tr>
                    </thead>
                    <tbody>
                      {digestSharedObjects.map((shared, idx) => (
                        <tr key={`shared-${idx}`}>
                          <td className="mono" title={shared.objectId}>
                            <span className="copyable-inline">
                              <span>{shortAddress(shared.objectId)}</span>
                              {renderCopyButton(shared.objectId, `shared-id-${idx}`)}
                            </span>
                          </td>
                          <td className="mono" title={shared.digest}>
                            <span className="copyable-inline">
                              <span>{short(shared.digest, 14, 10)}</span>
                              {renderCopyButton(shared.digest, `shared-digest-${idx}`)}
                            </span>
                          </td>
                          <td>{shared.version}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {!digestRawJson && digestDetailTab === 'events' && (
              <div>
                <h3>Events</h3>
                {digestEvents.length === 0 ? (
                  <p className="hint">No events emitted.</p>
                ) : (
                  <div className="list-cards">
                    {digestEvents.map((event, index) => {
                      const eventType = event.type?.split('::').pop() || event.type || 'Event'
                      return (
                        <details key={`event-${index}`} className="row-card">
                          <summary>
                            <span className="copyable-inline">
                              <span>{eventType}</span>
                              {renderCopyButton(eventType, `event-type-${index}`)}
                            </span>
                            <span className="mono copyable-inline">
                              <span>{event.transactionModule || '-'}</span>
                              {event.transactionModule
                                ? renderCopyButton(event.transactionModule, `event-module-${index}`)
                                : null}
                            </span>
                          </summary>
                          <pre>{JSON.stringify(event.parsedJson, null, 2)}</pre>
                        </details>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {result?.kind === 'object' && (
          <section className="panel">
            <h2>Object Details</h2>
            {!result.objectData ? (
              <p className="hint">Object details unavailable.</p>
            ) : (
              <div className="detail-grid">
                <div>
                  <p className="k">Object ID</p>
                  <p className="v mono">{result.objectData.objectId}</p>
                </div>
                <div>
                  <p className="k">Version</p>
                  <p className="v">{result.objectData.version}</p>
                </div>
                <div>
                  <p className="k">Type</p>
                  <p className="v mono">{result.objectData.type || 'Unknown'}</p>
                </div>
                <div>
                  <p className="k">Owner</p>
                  <p className="v mono">{stringifyOwner(result.objectData.owner)}</p>
                </div>
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  )
}

export default App
