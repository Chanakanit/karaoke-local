import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';

const ControlPanel = lazy(() => import('@/pages/ControlPanel'));
const TvPlayer = lazy(() => import('@/pages/TvPlayer'));

function RouteFallback() {
  return (
    <div className="flex h-screen w-screen items-center justify-center bg-[#F7F7F5] text-xs text-[#6E6C66]">
      Loading Karaoke...
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/" element={<ControlPanel />} />
          <Route path="/tv" element={<TvPlayer />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
