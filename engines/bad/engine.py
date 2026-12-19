from engines.base import Engine, register

@register("bad")
class Bad(Engine):
    def choose(self, fen, turn, legal_moves, ply):
        return {"san": "Qh5"}
