import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppProvider, useApp } from '../../context/AppContext.tsx';
function Fixture() {
  const { mappings, items, isLoadingData, getStockBreakdown, runAutoMapping, updateMapping } = useApp();
  const [result, setResult] = React.useState('idle');
  const stock = getStockBreakdown('ncc-item-a', 'ncc-supplier');
  return <main><button onClick={() => runAutoMapping('ncc-supplier').then(() => setResult('complete'), error => setResult(String(error)))}>Run auto mapping</button>
    <button onClick={() => {
      const mapping = mappings.find(m => m.id === 'map-03');
      if (mapping) void updateMapping(mapping).then(() => setResult('updated'), error => setResult(String(error)));
    }}>Save mapping</button>
    <output data-testid="state">{JSON.stringify({result, isLoadingData, items:items.length, mappings:mappings.map(m => ({id:m.id,sku:m.internalSku})), stock:stock.availableOrderQty, reserved:stock.reservedUnits})}</output></main>;
}
createRoot(document.getElementById('root')!).render(<AppProvider><Fixture /></AppProvider>);
