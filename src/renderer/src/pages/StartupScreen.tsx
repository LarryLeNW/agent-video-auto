export function StartupScreen() {
  return (
    <section className="startup-screen" aria-live="polite" aria-label="Đang khởi động ứng dụng">
      <div className="startup-ambient startup-ambient-one" />
      <div className="startup-ambient startup-ambient-two" />
      <div className="startup-brand">
        <span className="startup-mark" aria-hidden="true"><i /><i /><i /></span>
        <span className="startup-brand-name">VIDEO AI <b>AGENT</b></span>
      </div>
      <div className="startup-center">
        <span className="startup-eyebrow">CREATIVE WORKSPACE</span>
        <h1>Đang khởi động<span>.</span></h1>
        <p>Chuẩn bị không gian sáng tạo của bạn</p>
        <div className="startup-loader"><i /></div>
      </div>
      <span className="startup-footer">CHARACTERS&nbsp; · &nbsp;STORY&nbsp; · &nbsp;VIDEO</span>
    </section>
  );
}
