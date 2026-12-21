export default function HomePage() {
  return (
    <main
      style={{
        display: 'grid',
        minHeight: '100svh',
        placeItems: 'center',
        padding: 24,
        boxSizing: 'border-box',
        background: '#f4f7fb',
        color: '#182336',
        textAlign: 'center',
      }}
    >
      <h1 style={{ margin: 0, fontSize: 'clamp(1.75rem, 5vw, 3rem)' }}>
        Welcome to File Manager Cloud
      </h1>
    </main>
  );
}
