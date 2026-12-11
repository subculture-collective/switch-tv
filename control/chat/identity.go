package chat

import "hash/fnv"

// nameColors are the colours a sender's name can have. A message carries the
// colour's name, as no one value reads on both the light and the dark themes:
// web/src/styles/zaal.css gives each theme its --name-<colour>.
var nameColors = []string{"red", "orange", "gold", "green", "teal", "cyan", "blue", "indigo", "purple", "pink"}

// colorFor picks a user's name colour: the same one every time.
func colorFor(userID string) string {
	hash := fnv.New32a()
	_, _ = hash.Write([]byte(userID)) // Never fails.
	return nameColors[hash.Sum32()%uint32(len(nameColors))]
}

// badgesFor are the badges a sender's role gives them.
func badgesFor(role string) []string {
	switch role {
	case "streamer", "moderator", "admin":
		return []string{role}
	}
	return []string{}
}

// complete gives a message logged before chat stamped them its colour and, as
// the sender's role then is not known, no badges. Clients rely on both.
func (m *Message) complete() {
	if m.Color == "" {
		m.Color, m.Badges = colorFor(m.UserID), []string{}
	}
}
