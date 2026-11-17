// Avatar do perfil: mostra a foto (S3, via GET /profile), a inicial do nome ou um indicador de carregamento.
export default function ProfilePhoto({ name, src, loading = false }: { name: string; src: string | null; loading?: boolean }) {
  if (loading) return <div className="avatar avatar-loading" role="status" aria-label="Carregando foto do perfil" />
  if (src) return <img className="avatar avatar-photo" src={src} alt={`Foto de perfil de ${name}`} />
  return <div className="avatar" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</div>
}
