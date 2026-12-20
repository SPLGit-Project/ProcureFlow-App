import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppProvider, useApp } from '../../context/AppContext.tsx';
import ItemCatalogue from '../../components/ItemCatalogue.tsx';
function Fixture() {
  const { mappings, items, isLoadingData, isStockReady, getStockBreakdown, getEffectiveStock, runAutoMapping, updateMapping, deleteMapping, mappingRefreshError, retryMappingRefresh, availability } = useApp();
  const [result, setResult] = React.useState('idle');
  const [showCatalogue, setShowCatalogue] = React.useState(false);
  const stock = getStockBreakdown('ncc-item-a', 'ncc-supplier');
  return <main><button onClick={() => runAutoMapping('ncc-supplier').then(() => setResult('complete'), error => setResult(String(error)))}>Run auto mapping</button>
    <button onClick={() => {
      const mapping = mappings.find(m => m.id === 'map-03');
      if (mapping) void updateMapping(mapping).then(value => setResult(value.status), error => setResult(String(error)));
    }}>Save mapping</button>
    <button onClick={() => void deleteMapping('map-02').then(value => setResult(value.status), error => setResult(String(error)))}>Delete mapping</button>
    <button onClick={() => void retryMappingRefresh().then(ok => setResult(ok ? 'recovered' : 'recovery failed'))}>Retry refresh</button>
    <button onClick={() => setShowCatalogue(value => !value)}>Toggle catalogue</button>
    {showCatalogue && <ItemCatalogue />}
    <output data-testid="state">{JSON.stringify({result, isLoadingData, items:items.length, isStockReady, mappingRefreshError, availabilityCount:availability.length, effective:getEffectiveStock('ncc-item-a','ncc-supplier'), mappings:mappings.map(m => ({id:m.id,sku:m.internalSku})), stock:stock.availableOrderQty, reserved:stock.reservedUnits})}</output></main>;
}
createRoot(document.getElementById('root')!).render(<AppProvider><Fixture /></AppProvider>);
