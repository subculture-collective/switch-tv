// The channel's About section under the video: the streamer's text, links and panels. Panels are
// plain text, an image and a link; nothing the streamer writes is read as HTML.
import "../../styles/about.css";
import { type ChannelInfo, hasAbout, type Panel } from "../../channel-info.ts";

// Links lead off the site to places the streamer chose.
const external = { target: "_blank", rel: "noopener noreferrer nofollow ugc" } as const;

export function About({ name, info }: { name: string; info: ChannelInfo | undefined }) {
  if (!info || !hasAbout(info)) return null;
  return (
    <section className="about" aria-labelledby="about-title">
      <h2 id="about-title">About {name}</h2>
      {info.about && <p className="about-text">{info.about}</p>}
      {info.links.length > 0 && (
        <ul className="about-links" aria-label="Links">
          {info.links.map((link) => (
            <li key={`${link.label} ${link.url}`}>
              <a href={link.url} {...external}>
                {link.label}
              </a>
            </li>
          ))}
        </ul>
      )}
      {info.panels.length > 0 && (
        <ul className="about-panels" aria-label="Panels">
          {info.panels.map((panel, index) => (
            // Panels may repeat one another, and their order is the streamer's.
            // biome-ignore lint/suspicious/noArrayIndexKey: the list changes only by a reload
            <li key={index}>
              <PanelCard panel={panel} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function PanelCard({ panel }: { panel: Panel }) {
  const image = panel.image_url && (
    <img src={panel.image_url} alt={panel.title} loading="lazy" referrerPolicy="no-referrer" />
  );
  return (
    <article className="about-panel">
      {image && panel.link_url ? (
        <a href={panel.link_url} {...external}>
          {image}
        </a>
      ) : (
        image
      )}
      {panel.title && <h3>{panel.title}</h3>}
      {panel.text && <p>{panel.text}</p>}
      {panel.link_url && !image && (
        <a href={panel.link_url} {...external}>
          {panel.link_url}
        </a>
      )}
    </article>
  );
}
